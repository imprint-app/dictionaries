import { createGunzip, gzipSync, inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { createRequire } from "node:module";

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
  oewn: process.env.IMPRINT_OEWN_URL || "https://en-word.net/static/english-wordnet-2025-json.zip",
  // The full JMdict, every gloss language; jmdict-es keeps the Spanish ones.
  jmdictAll: process.env.IMPRINT_JMDICT_ALL_URL || "https://www.edrdg.org/pub/Nihongo/JMdict.gz",
  // The Korean Basic Dictionary's own monthly export: JSON files in a ZIP.
  krdict: process.env.IMPRINT_KRDICT_URL || "https://krdict.korean.go.kr/dicBatchDownload?seq=223",
  // English Wiktionary, already parsed by wiktextract, one JSON entry a line.
  wiktionaryEs: process.env.IMPRINT_WIKTIONARY_ES_URL || "https://kaikki.org/dictionary/Spanish/kaikki.org-dictionary-Spanish.jsonl.gz",
  wiktionaryFr: process.env.IMPRINT_WIKTIONARY_FR_URL || "https://kaikki.org/dictionary/French/kaikki.org-dictionary-French.jsonl.gz",
  // English Wiktionary is read only for what each form is a form of.
  wiktionaryEn: process.env.IMPRINT_WIKTIONARY_EN_URL || "https://kaikki.org/dictionary/English/kaikki.org-dictionary-English.jsonl.gz"
};
// For a local run: IMPRINT_ONLY=krdict,wiktionary build just those sources
// (the catalog then lists only their packs). A source may be a local path.
const only = new Set(String(process.env.IMPRINT_ONLY || "").split(",").map(value => value.trim()).filter(Boolean));
const wanted = name => !only.size || only.has(name);
const isLocal = source => !/^https?:/i.test(source);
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
  if (isLocal(url)) {
    const chunks = [];
    for await (const chunk of createReadStream(url).pipe(createGunzip())) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }
  const response = await fetch(url, { headers: { "User-Agent": "Imprint dictionary builder/1.0" } });
  if (!response.ok || !response.body) throw new Error(`${url} returned HTTP ${response.status}`);
  const chunks = [];
  for await (const chunk of Readable.fromWeb(response.body).pipe(createGunzip())) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// A gzipped JSON-lines source, one parsed line at a time: Wiktionary's
// Spanish is over a gigabyte unpacked, too much to hold as one string.
async function* gzipJsonLines(source) {
  let input;
  if (isLocal(source)) input = createReadStream(source);
  else {
    const response = await fetch(source, { headers: { "User-Agent": "Imprint dictionary builder/1.0" } });
    if (!response.ok || !response.body) throw new Error(`${source} returned HTTP ${response.status}`);
    input = Readable.fromWeb(response.body);
  }
  for await (const line of createInterface({ input: input.pipe(createGunzip()), crlfDelay: Infinity })) {
    if (line) yield JSON.parse(line);
  }
}

async function downloadBuffer(url) {
  if (isLocal(url)) return readFile(url);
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
      // Each part of speech keeps its first few senses, and `dp` says which
      // part each definition is, so a form can lead with its own part (went:
      // go the verb, not go the board game).
      const partSenses = new Map();
      for (const sense of senses) {
        const part = WORDNET_PARTS[sense.part] || sense.part;
        const list = partSenses.get(part) || [];
        for (const definition of synsets.get(sense.synset)?.definition || []) {
          if (list.length < 4 && !list.includes(definition)) list.push(definition);
        }
        partSenses.set(part, list);
      }
      const pairs = [];
      for (const [part, list] of partSenses) {
        for (const definition of list) if (!pairs.some(pair => pair[0] === definition)) pairs.push([definition, part]);
      }
      const kept = pairs.slice(0, 12);
      const definitions = kept.map(pair => pair[0]);
      if (!definitions.length) continue;
      const partsOfSpeech = unique(senses.map(sense => WORDNET_PARTS[sense.part] || sense.part)).slice(0, 4);
      add(shards, lemma.toLocaleLowerCase("en"), {
        h: lemma,
        d: definitions,
        dp: kept.map(pair => pair[1]),
        p: partsOfSpeech,
        i: senses[0]?.id || "",
        v: "2025"
      });
      entries += 1;
    }
  }
  // ".1": rows say each definition's part of speech (dp); a new version makes
  // installed copies fetch it again.
  return { shards, entries, version: "2025.1" };
}

// JMdict's Spanish glosses, from the full file (JMdict_e has English only).
// Same row as the English pack, so the extension reads both one way.
function buildJmdictSpanish(xml) {
  const entities = Object.fromEntries([...xml.matchAll(/<!ENTITY\s+([\w.-]+)\s+"([^"]*)">/g)]
    .map(match => [match[1], decodeXml(match[2])]));
  const version = xml.match(/JMdict created:\s*(\d{4}-\d{2}-\d{2})/)?.[1] || new Date().toISOString().slice(0, 10);
  const spanish = sense => [...sense.matchAll(/<gloss\s[^>]*xml:lang="spa"[^>]*>([\s\S]*?)<\/gloss>/g)]
    .map(match => decodeXml(match[1].replace(/<[^>]+>/g, ""), entities)).filter(Boolean);
  const shards = [];
  let entries = 0;
  for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = match[1];
    const senses = [...entry.matchAll(/<sense>([\s\S]*?)<\/sense>/g)].map(sense => sense[1]);
    const definitions = unique(senses.flatMap(spanish)).slice(0, 6);
    const spellings = values(entry, "keb", entities);
    const readings = values(entry, "reb", entities);
    if (!definitions.length || (!spellings.length && !readings.length)) continue;
    const partsOfSpeech = unique(senses.flatMap(sense => values(sense, "pos", entities))).slice(0, 4);
    const priority = values(entry, "ke_pri", entities).concat(values(entry, "re_pri", entities));
    const common = priority.some(code => /^(?:news1|ichi1|spec1|gai1|nf\d\d)$/i.test(code));
    const row = {
      h: spellings[0] || readings[0],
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

// The Korean Basic Dictionary: about 54,000 learner headwords, each sense
// translated into eleven languages. One pack per reference language, so a
// learner downloads only the translations they read.
const KRDICT_LANGUAGES = { en: "영어", zh: "중국어", ja: "일본어", es: "스페인어" };
const KOREAN_PARTS = {
  "명사": "noun", "의존 명사": "dependent noun", "대명사": "pronoun", "수사": "numeral", "동사": "verb",
  "보조 동사": "auxiliary verb", "형용사": "adjective", "보조 형용사": "auxiliary adjective", "관형사": "determiner",
  "부사": "adverb", "감탄사": "interjection", "조사": "particle", "어미": "ending", "접사": "affix"
};
const KOREAN_LEVELS = { "초급": "beginner", "중급": "intermediate", "고급": "advanced" };
const list = value => (value == null ? [] : [].concat(value));
const feats = node => Object.fromEntries(list(node?.feat).map(feat => [feat.att, feat.val]));

function buildKrdict(archive) {
  const shards = Object.fromEntries(Object.keys(KRDICT_LANGUAGES).map(code => [code, []]));
  const entries = Object.fromEntries(Object.keys(KRDICT_LANGUAGES).map(code => [code, 0]));
  let version = "";
  for (const [name, body] of unzip(archive)) {
    if (!/\.json$/i.test(name)) continue;
    const resource = JSON.parse(body.toString("utf8")).LexicalResource;
    version ||= String(feats(resource.GlobalInformation).creationDate || "").slice(0, 10).replaceAll("/", "-");
    for (const entry of list(resource.Lexicon?.LexicalEntry)) {
      const about = feats(entry);
      const lemma = list(entry.Lemma).map(feats).find(item => item.writtenForm)?.writtenForm || "";
      // Affixes and endings are written with a hyphen (-님, -었-): looked up
      // bare, as a learner would select them.
      const headword = lemma.replace(/\d+$/u, "").replace(/^-+|-+$/g, "");
      if (!headword) continue;
      const pronunciation = list(entry.WordForm).map(feats).find(item => item.type === "발음")?.pronunciation || "";
      const part = KOREAN_PARTS[about.partOfSpeech];
      const level = KOREAN_LEVELS[about.vocabularyLevel];
      const senses = list(entry.Sense);
      for (const [code, language] of Object.entries(KRDICT_LANGUAGES)) {
        const definitions = unique(senses.map(sense => {
          const equivalent = list(sense.Equivalent).map(feats).find(item => item.language === language);
          return String(equivalent?.lemma || equivalent?.definition || "").trim();
        })).slice(0, 6);
        if (!definitions.length) continue;
        add(shards[code], headword, {
          h: headword,
          r: pronunciation.replaceAll("ː", ""),
          d: definitions,
          p: part ? [part] : [],
          t: level ? [level] : [],
          i: String(entry.val || ""),
          ...(about.origin && about.origin !== headword ? { o: about.origin } : {}),
          v: version
        });
        entries[code] += 1;
      }
    }
  }
  return { shards, entries, version };
}

// English Wiktionary's entries for one language, as wiktextract parses them.
// A word's own senses become definitions; an inflected form (fue, irai) keeps
// only what it is a form of, and the extension shows that word's meaning with
// the form named beside it.
async function buildWiktionary(source) {
  const shards = [];
  let entries = 0;
  for await (const entry of gzipJsonLines(source)) {
    const word = String(entry.word || "").trim();
    if (!word || word.split(/\s+/).length > 4) continue;
    const key = word.toLocaleLowerCase();
    const definitions = [];
    const bases = [];
    for (const sense of entry.senses || []) {
      if ((sense.tags || []).includes("no-gloss")) continue;
      const gloss = String((sense.glosses || []).at(-1) || "").trim();
      if (!gloss) continue;
      const base = sense.form_of?.[0]?.word || sense.alt_of?.[0]?.word || "";
      if (base && base !== word) bases.push({ b: base, g: gloss });
      else definitions.push(gloss);
    }
    const part = entry.pos ? [entry.pos] : [];
    if (definitions.length) add(shards, key, { h: word, p: part, d: unique(definitions).slice(0, 6) });
    for (const base of bases.slice(0, 3)) add(shards, key, { h: word, p: part, ...base });
    if (definitions.length || bases.length) entries += 1;
  }
  return { shards, entries, version: new Date().toISOString().slice(0, 10) };
}

// English forms: what each inflected word is a form of, from the "form of"
// senses (went → go, "simple past of go"). No meanings; the learner's own
// dictionary explains the base. Spellings that are wrong, archaic or
// dialectal are left out, so they never send a word somewhere unexpected.
const SKIPPED_FORM_TAGS = new Set(["misspelling", "obsolete", "archaic", "nonstandard", "dialectal", "rare", "pronunciation-spelling", "eye-dialect", "colloquial", "slang"]);
async function buildEnglishForms(source) {
  const shards = [];
  const seen = new Map();
  let entries = 0;
  for await (const entry of gzipJsonLines(source)) {
    const word = String(entry.word || "").trim();
    if (!word || /\s/.test(word)) continue;
    const key = word.toLocaleLowerCase("en");
    for (const sense of entry.senses || []) {
      const base = String(sense.form_of?.[0]?.word || "").trim();
      if (!base || base.toLocaleLowerCase("en") === key || /\s/.test(base)) continue;
      if ((sense.tags || []).some(tag => SKIPPED_FORM_TAGS.has(tag))) continue;
      // A capitalized entry is a name or an abbreviation (WAs, plural of WA),
      // and shares its key with the word a learner clicks (was).
      if (word !== key) continue;
      // The form line only: "simple past of leave", without the sense the
      // page quotes after it or a closing full stop.
      const gloss = String((sense.glosses || []).at(-1) || "").replace(/\s*\(“[^”]*”\)/g, "").replace(/\.$/, "").trim();
      const bases = seen.get(key) || new Set();
      if (bases.has(base) || bases.size >= 2) continue;
      if (!bases.size) entries += 1;
      bases.add(base);
      seen.set(key, bases);
      add(shards, key, { b: base, g: gloss });
    }
  }
  return { shards, entries, version: new Date().toISOString().slice(0, 10) };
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

// Each source is read, then its packs written, so only one source's rows are
// in memory at a time.
await rm(outputRoot, { recursive: true, force: true });
await mkdir(outputRoot, { recursive: true });
const credit = {
  jmdict: { source: "EDRDG", license: "CC BY-SA 4.0", home: "https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project" },
  cedict: { source: "MDBG", license: "CC BY-SA 4.0", home: "https://cc-cedict.org/wiki/" },
  oewn: { source: "Global WordNet Association", license: "CC BY 4.0", home: "https://en-word.net/" },
  krdict: { source: "National Institute of Korean Language", license: "CC BY-SA 2.0 KR", home: "https://krdict.korean.go.kr/" },
  wiktionary: { source: "Wiktionary via Kaikki", license: "CC BY-SA 4.0", home: "https://kaikki.org/" },
  ipadic: { source: "IPADIC (NAIST) with JMdict additions", license: "IPADIC licence; JMdict CC BY-SA 4.0", home: "https://github.com/taku910/mecab/tree/master/mecab-ipadic" }
};
const packs = [];
const pack = async (id, name, from, to, about, built, shards) => {
  packs.push({ id, name, from, to, ...about, version: built.version, entries: built.entries, ...await writeShards(id, shards) });
  console.log(`dictionary build: ${id} — ${built.entries} entries`);
};

// JMdict's rows, once each, for the analyzer's added verbs and adjectives.
let jmdictRows = null;
const rowsOf = shards => {
  const byId = new Map();
  for (const shard of shards) for (const rows of Object.values(shard || {})) for (const row of rows) byId.set(row.i || row.h, row);
  return [...byId.values()];
};

if (wanted("jmdict")) {
  console.log("dictionary build: downloading JMdict…");
  const jmdict = buildJmdict(await downloadGzipText(sources.jmdict));
  await pack("jmdict", "JMdict", "ja", ["en"], credit.jmdict, jmdict, jmdict.shards);
  jmdictRows = rowsOf(jmdict.shards);
}
// Not a dictionary: the Japanese analyzer's own (which word a sentence's
// characters make, and each word's dictionary form). Its twelve files keep
// the names kuromoji reads them by.
if (wanted("ipadic")) {
  console.log("dictionary build: building the Japanese analyzer dictionary…");
  if (!jmdictRows) jmdictRows = rowsOf(buildJmdict(await downloadGzipText(sources.jmdict)).shards);
  const { buildIpadic } = createRequire(import.meta.url)("./ipadic.cjs");
  const ipadic = await buildIpadic(jmdictRows);
  for (const [file, body] of Object.entries(ipadic.files)) await writeFile(join(outputRoot, `ipadic-${file}.gz`), body);
  const body = buildPack("ipadic", ipadic.files);
  await writeFile(join(outputRoot, "ipadic.imprintpack"), body);
  packs.push({
    id: "ipadic", name: "IPADIC", from: "ja", to: [], ...credit.ipadic,
    version: new Date().toISOString().slice(0, 10), entries: ipadic.words,
    url: `${downloadBase}ipadic.imprintpack`, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex")
  });
  console.log(`dictionary build: ipadic — ${ipadic.words} JMdict words added (${ipadic.rows} rows)`);
}
if (wanted("cedict")) {
  console.log("dictionary build: downloading CC-CEDICT…");
  const cedict = buildCedict(await downloadGzipText(sources.cedict));
  await pack("cedict-zh", "CC-CEDICT", "zh", ["en"], credit.cedict, cedict, cedict.zhShards);
  await pack("cedict-en", "CC-CEDICT", "en", ["zh"], credit.cedict, cedict, cedict.enShards);
}
if (wanted("oewn")) {
  console.log("dictionary build: downloading Open English WordNet…");
  const oewn = buildOewn(await downloadBuffer(sources.oewn));
  await pack("oewn", "Open English WordNet", "en", ["en"], credit.oewn, oewn, oewn.shards);
}
if (wanted("jmdict-es")) {
  console.log("dictionary build: downloading the full JMdict…");
  const jmdictEs = buildJmdictSpanish(await downloadGzipText(sources.jmdictAll));
  await pack("jmdict-es", "JMdict", "ja", ["es"], credit.jmdict, jmdictEs, jmdictEs.shards);
}
if (wanted("krdict")) {
  console.log("dictionary build: downloading the Korean Basic Dictionary…");
  const krdict = buildKrdict(await downloadBuffer(sources.krdict));
  for (const code of Object.keys(KRDICT_LANGUAGES)) {
    await pack(`krdict-${code}`, "Korean Basic Dictionary", "ko", [code], credit.krdict,
      { version: krdict.version, entries: krdict.entries[code] }, krdict.shards[code]);
  }
}
if (wanted("wiktionary")) {
  for (const [code, source] of [["es", sources.wiktionaryEs], ["fr", sources.wiktionaryFr]]) {
    console.log(`dictionary build: reading Wiktionary (${code})…`);
    const wiktionary = await buildWiktionary(source);
    await pack(`wiktionary-${code}`, "Wiktionary", code, ["en"], credit.wiktionary, wiktionary, wiktionary.shards);
  }
}

if (wanted("english-forms")) {
  console.log("dictionary build: reading Wiktionary (English forms)…");
  const forms = await buildEnglishForms(sources.wiktionaryEn);
  await pack("english-forms", "English forms", "en", [], credit.wiktionary, forms, forms.shards);
}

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
await writeFile(join(outputRoot, "NOTICE.md"), `# Dictionaries

- JMdict (Japanese–English and Japanese–Spanish) is provided by the Electronic Dictionary Research and Development Group (EDRDG). Its generated shards are redistributed under CC BY-SA 4.0. <https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project>
- CC-CEDICT is provided by the CC-CEDICT project / MDBG. Its generated shards are redistributed under CC BY-SA 4.0. <https://cc-cedict.org/wiki/>
- Open English WordNet is provided by the Open English WordNet community. Its generated shards are redistributed under CC BY 4.0. <https://en-word.net/>
- The Korean Basic Dictionary (한국어기초사전) is provided by the National Institute of Korean Language. Its translations into English, Chinese, Japanese and Spanish are redistributed under CC BY-SA 2.0 KR. <https://krdict.korean.go.kr/>
- The Spanish and French entries of the English Wiktionary, and the "form of" senses of its English entries, are provided by Wiktionary's contributors, as extracted by Kaikki (wiktextract). They are redistributed under CC BY-SA 4.0. <https://kaikki.org/>
- The Japanese analyzer dictionary is built with kuromoji (Apache License 2.0) from IPADIC (mecab-ipadic, copyright Nara Institute of Science and Technology, redistributed under its own licence, which allows redistribution with this notice), with verbs and adjectives added from JMdict (CC BY-SA 4.0). <https://github.com/taku910/mecab/tree/master/mecab-ipadic>

Licence texts: <https://creativecommons.org/licenses/by-sa/4.0/>, <https://creativecommons.org/licenses/by-sa/2.0/kr/> and <https://creativecommons.org/licenses/by/4.0/>. Every displayed dictionary result preserves its source attribution.
`);
console.log(`dictionary build: wrote ${packs.reduce((sum, item) => sum + item.bytes, 0)} bytes in ${packs.length} packs`);
