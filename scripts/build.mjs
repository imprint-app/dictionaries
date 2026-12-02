import { createGunzip, gzipSync, inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";

// Builds every pack from its upstream source into one flat folder, ready to be
// attached to a release: <pack>-<bucket>.json.gz for each of 64 shards, plus
// catalog.json, which the extension reads to list and download the packs.
//   node scripts/build.mjs <output-dir>
// RELEASE_TAG names the release the files will be attached to, so the catalog
// can point at them; without it the catalog points at the latest release.
const outputRoot = resolve(process.argv[2] || "dist");
const REPOSITORY = "imprint-app/dictionaries";
const releaseTag = process.env.RELEASE_TAG || "";
const downloadBase = releaseTag
  ? `https://github.com/${REPOSITORY}/releases/download/${releaseTag}/`
  : `https://github.com/${REPOSITORY}/releases/latest/download/`;
const sources = {
  jmdict: process.env.IMPRINT_JMDICT_URL || "https://www.edrdg.org/pub/Nihongo/JMdict_e.gz",
  cedict: process.env.IMPRINT_CEDICT_URL || "https://cc-cedict.org/editor/editor_export_cedict.php?c=gz",
  oewn: process.env.IMPRINT_OEWN_URL || "https://en-word.net/static/english-wordnet-2025-json.zip"
};
const BUCKET_COUNT = 64;

function bucketFor(value) {
  let hash = 0x811c9dc5;
  for (const character of String(value || "")) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % BUCKET_COUNT;
}

function decodeXml(value, entities = {}) {
  return String(value || "").replace(/&(#x[\da-f]+|#\d+|[\w.-]+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const hexadecimal = entity[1]?.toLowerCase() === "x";
      return String.fromCodePoint(Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10));
    }
    return ({ amp: "&", apos: "'", gt: ">", lt: "<", quot: "\"", ...entities })[entity] ?? match;
  }).trim();
}

function values(xml, tag, entities = {}) {
  return [...String(xml || "").matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "g"))]
    .map(match => decodeXml(match[1].replace(/<[^>]+>/g, ""), entities))
    .filter(Boolean);
}

function first(xml, tag, entities = {}) {
  return values(xml, tag, entities)[0] || "";
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function add(shards, key, row) {
  const normalized = String(key || "").normalize("NFKC").trim();
  if (!normalized) return;
  const bucket = bucketFor(normalized);
  const shard = shards[bucket] || (shards[bucket] = Object.create(null));
  const rows = shard[normalized] || (shard[normalized] = []);
  if (!rows.some(existing => JSON.stringify(existing) === JSON.stringify(row))) rows.push(row);
}

async function downloadGzipText(url) {
  const response = await fetch(url, { headers: { "User-Agent": "Imprint dictionary builder/1.0" } });
  if (!response.ok || !response.body) throw new Error(`${url} returned HTTP ${response.status}`);
  const chunks = [];
  for await (const chunk of Readable.fromWeb(response.body).pipe(createGunzip())) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function downloadBuffer(url) {
  const response = await fetch(url, { headers: { "User-Agent": "Imprint dictionary builder/1.0" } });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function unzip(buffer) {
  let end = buffer.length - 22;
  while (end >= Math.max(0, buffer.length - 65557) && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error("Dictionary ZIP has no central directory.");
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = new Map();
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("Dictionary ZIP central directory is invalid.");
    const compression = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const body = compression === 0 ? compressed : compression === 8 ? inflateRawSync(compressed) : null;
    if (!body) throw new Error(`Dictionary ZIP uses unsupported compression method ${compression}.`);
    files.set(name, body);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function buildJmdict(xml) {
  const entities = Object.fromEntries([...xml.matchAll(/<!ENTITY\s+([\w.-]+)\s+"([^"]*)">/g)]
    .map(match => [match[1], decodeXml(match[2])]));
  const version = xml.match(/JMdict created:\s*(\d{4}-\d{2}-\d{2})/)?.[1] || new Date().toISOString().slice(0, 10);
  const shards = [];
  let entries = 0;
  for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = match[1];
    const spellings = values(entry, "keb", entities);
    const readings = values(entry, "reb", entities);
    const senses = [...entry.matchAll(/<sense>([\s\S]*?)<\/sense>/g)].map(sense => sense[1]);
    const definitions = unique(senses.flatMap(sense => values(sense, "gloss", entities))).slice(0, 6);
    if (!definitions.length || (!spellings.length && !readings.length)) continue;
    const partsOfSpeech = unique(senses.flatMap(sense => values(sense, "pos", entities))).slice(0, 4);
    const priority = values(entry, "ke_pri", entities).concat(values(entry, "re_pri", entities));
    const common = priority.some(code => /^(?:news1|ichi1|spec1|gai1|nf\d\d)$/i.test(code));
    const headword = spellings[0] || readings[0];
    const row = {
      h: headword,
      r: readings[0] || "",
      d: definitions,
      p: partsOfSpeech,
      t: common ? ["common word"] : [],
      i: first(entry, "ent_seq", entities),
      c: common,
      v: version
    };
    for (const form of unique([...spellings, ...readings])) add(shards, form, row);
    entries += 1;
  }
  return { shards, entries, version };
}

const ENGLISH_STOP_WORDS = new Set(["a", "an", "and", "as", "at", "be", "by", "for", "from", "in", "of", "on", "or", "the", "to", "with"]);

function englishKeys(definition) {
  const clean = String(definition || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(?:CL|classifier):.*$/i, " ")
    .toLocaleLowerCase("en")
    .replace(/[^\p{L}\p{N}' -]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = clean.match(/[a-z][a-z'-]{1,}/g) || [];
  return unique([
    clean.length >= 2 && clean.length <= 60 ? clean : "",
    ...words.filter(word => !ENGLISH_STOP_WORDS.has(word))
  ]);
}

function buildCedict(text) {
  const version = text.match(/^#!\s*date=(.+)$/m)?.[1]?.trim() || new Date().toISOString().slice(0, 10);
  const zhShards = [];
  const enShards = [];
  let entries = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(\S+)\s+(\S+)\s+\[([^\]]*)\]\s+\/(.*)\/$/);
    if (!match) continue;
    const [, traditional, simplified, pinyin, definitionBlock] = match;
    const definitions = definitionBlock.split("/").map(value => value.trim()).filter(Boolean).slice(0, 8);
    if (!definitions.length) continue;
    const zhRow = { h: traditional, s: simplified, r: pinyin, d: definitions, v: version };
    add(zhShards, traditional, zhRow);
    add(zhShards, simplified, zhRow);
    for (const definition of definitions) {
      const keys = englishKeys(definition);
      const exact = keys[0] || "";
      for (const key of keys) {
        add(enShards, key.toLocaleLowerCase("en"), {
          h: traditional,
          r: pinyin,
          v: version,
          ...(key === exact ? { x: 1 } : {})
        });
      }
    }
    entries += 1;
  }
  return { zhShards, enShards, entries, version };
}

const WORDNET_PARTS = { n: "noun", v: "verb", a: "adjective", s: "adjective", r: "adverb" };

function buildOewn(archive) {
  const files = unzip(archive);
  const synsets = new Map();
  for (const [name, body] of files) {
    if (!/^(?:noun|verb|adj|adv)\..+\.json$/i.test(name)) continue;
    for (const [id, value] of Object.entries(JSON.parse(body.toString("utf8")))) synsets.set(id, value);
  }
  const shards = [];
  let entries = 0;
  for (const [name, body] of files) {
    if (!/^entries-.+\.json$/i.test(name)) continue;
    for (const [lemma, byPart] of Object.entries(JSON.parse(body.toString("utf8")))) {
      const senses = Object.entries(byPart || {}).flatMap(([part, value]) =>
        (value?.sense || []).map(sense => ({ ...sense, part })));
      const definitions = unique(senses.flatMap(sense => synsets.get(sense.synset)?.definition || [])).slice(0, 8);
      if (!definitions.length) continue;
      const partsOfSpeech = unique(senses.map(sense => WORDNET_PARTS[sense.part] || sense.part)).slice(0, 4);
      add(shards, lemma.toLocaleLowerCase("en"), {
        h: lemma,
        d: definitions,
        p: partsOfSpeech,
        i: senses[0]?.id || "",
        v: "2025"
      });
      entries += 1;
    }
  }
  return { shards, entries, version: "2025" };
}

// The same 64 shards as one file, which is what the extension downloads: one
// request, one checksum. Keep this layout in step with the extension's
// dictionary-pack.js:
//   "IMPK" | uint32 big-endian header length | header JSON | shards end to end
// header: { format: "imprint-pack", version: 1, id, shards: { "0a": [offset, length] } }
// with offsets counted from the first byte after the header.
function buildPack(id, shards) {
  const index = {};
  let offset = 0;
  for (const [name, body] of Object.entries(shards)) {
    index[name] = [offset, body.length];
    offset += body.length;
  }
  const header = Buffer.from(JSON.stringify({ format: "imprint-pack", version: 1, id, shards: index }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return Buffer.concat([Buffer.from("IMPK"), length, header, ...Object.values(shards)]);
}

// Writes a pack's 64 shards and its single-file form, and returns what the
// catalog says about the file a learner downloads.
async function writeShards(name, shards) {
  const compressed = {};
  for (let index = 0; index < BUCKET_COUNT; index += 1) {
    const hex = index.toString(16).padStart(2, "0");
    compressed[hex] = gzipSync(JSON.stringify(shards[index] || {}), { level: 9 });
    await writeFile(join(outputRoot, `${name}-${hex}.json.gz`), compressed[hex]);
  }
  const pack = buildPack(name, compressed);
  await writeFile(join(outputRoot, `${name}.imprintpack`), pack);
  return {
    url: `${downloadBase}${name}.imprintpack`,
    bytes: pack.length,
    sha256: createHash("sha256").update(pack).digest("hex")
  };
}

console.log("dictionary build: downloading JMdict…");
const jmdict = buildJmdict(await downloadGzipText(sources.jmdict));
console.log(`dictionary build: parsed ${jmdict.entries} JMdict entries`);
console.log("dictionary build: downloading CC-CEDICT…");
const cedict = buildCedict(await downloadGzipText(sources.cedict));
console.log(`dictionary build: parsed ${cedict.entries} CC-CEDICT entries`);
console.log("dictionary build: downloading Open English WordNet…");
const oewn = buildOewn(await downloadBuffer(sources.oewn));
console.log(`dictionary build: parsed ${oewn.entries} Open English WordNet entries`);

await rm(outputRoot, { recursive: true, force: true });
await mkdir(outputRoot, { recursive: true });
const credit = {
  jmdict: { source: "EDRDG", license: "CC BY-SA 4.0", home: "https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project" },
  cedict: { source: "MDBG", license: "CC BY-SA 4.0", home: "https://cc-cedict.org/wiki/" },
  oewn: { source: "Global WordNet Association", license: "CC BY 4.0", home: "https://en-word.net/" }
};
const packs = [
  { id: "jmdict", name: "JMdict", from: "ja", to: ["en"], ...credit.jmdict, version: jmdict.version, entries: jmdict.entries, ...await writeShards("jmdict", jmdict.shards) },
  { id: "cedict-zh", name: "CC-CEDICT", from: "zh", to: ["en"], ...credit.cedict, version: cedict.version, entries: cedict.entries, ...await writeShards("cedict-zh", cedict.zhShards) },
  { id: "cedict-en", name: "CC-CEDICT", from: "en", to: ["zh"], ...credit.cedict, version: cedict.version, entries: cedict.entries, ...await writeShards("cedict-en", cedict.enShards) },
  { id: "oewn", name: "Open English WordNet", from: "en", to: ["en"], ...credit.oewn, version: oewn.version, entries: oewn.entries, ...await writeShards("oewn", oewn.shards) }
];
await writeFile(join(outputRoot, "catalog.json"), JSON.stringify({
  schema: 1,
  generatedAt: new Date().toISOString(),
  release: releaseTag || null,
  downloadBase,
  shards: BUCKET_COUNT,
  // Each pack is one file, <id>.imprintpack at its url, checked by sha256; the
  // same data is also there as <id>-00.json.gz … <id>-3f.json.gz under downloadBase.
  packs
}, null, 2));
const sizes = Object.fromEntries(packs.map(pack => [pack.id, pack.bytes]));
await writeFile(join(outputRoot, "NOTICE.md"), `# Dictionaries\n\n- JMdict is provided by the Electronic Dictionary Research and Development Group (EDRDG). Its generated shards are redistributed under CC BY-SA 4.0. <https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project>\n- CC-CEDICT is provided by the CC-CEDICT project / MDBG. Its generated shards are redistributed under CC BY-SA 4.0. <https://cc-cedict.org/wiki/>\n- Open English WordNet is provided by the Open English WordNet community. Its generated shards are redistributed under CC BY 4.0. <https://en-word.net/>\n\nLicence texts: <https://creativecommons.org/licenses/by-sa/4.0/> and <https://creativecommons.org/licenses/by/4.0/>. Every displayed dictionary result preserves its source attribution.\n`);
console.log(`dictionary build: wrote ${Object.values(sizes).reduce((sum, size) => sum + size, 0)} compressed bytes`);
