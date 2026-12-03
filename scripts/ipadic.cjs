// The Japanese analyzer's dictionary: kuromoji's binary IPADIC, rebuilt from
// the IPADIC seed, plus the JMdict verbs and i-adjectives IPADIC lacks
// (ググる, バズる, エモい), so the analyzer reads them as one word with a
// dictionary form instead of as unknown characters. kuromoji reads these
// twelve files by name; the pack carries them as they are.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const kuromoji = require("kuromoji");

const SEED = path.join(path.dirname(require.resolve("mecab-ipadic-seed/package.json")), "lib", "dict");
const FILES = [
  "base.dat", "check.dat", "tid.dat", "tid_pos.dat", "tid_map.dat", "cc.dat",
  "unk.dat", "unk_pos.dat", "unk_map.dat", "unk_char.dat", "unk_compat.dat", "unk_invoke.dat"
];

const seedLines = file => fs.readFileSync(path.join(SEED, file), "utf8").split(/\r?\n/).filter(Boolean);
const seedCsvs = () => fs.readdirSync(SEED).filter(file => /\.csv$/.test(file));

// The seed's rows and the extra rows, as kuromoji's twelve gzipped files.
function buildFiles(extraLines = []) {
  const builder = kuromoji.dictionaryBuilder();
  for (const file of seedCsvs()) for (const line of seedLines(file)) builder.addTokenInfoDictionary(line);
  for (const line of extraLines) builder.addTokenInfoDictionary(line);
  seedLines("matrix.def").forEach(line => builder.putCostMatrixLine(line));
  seedLines("char.def").forEach(line => builder.putCharDefLine(line));
  seedLines("unk.def").forEach(line => builder.putUnkDefLine(line));
  const dic = builder.build();
  const typed = {
    "base.dat": dic.trie.bc.getBaseBuffer(), "check.dat": dic.trie.bc.getCheckBuffer(),
    "tid.dat": dic.token_info_dictionary.dictionary.buffer, "tid_pos.dat": dic.token_info_dictionary.pos_buffer.buffer,
    "tid_map.dat": dic.token_info_dictionary.targetMapToBuffer(), "cc.dat": dic.connection_costs.buffer,
    "unk.dat": dic.unknown_dictionary.dictionary.buffer, "unk_pos.dat": dic.unknown_dictionary.pos_buffer.buffer,
    "unk_map.dat": dic.unknown_dictionary.targetMapToBuffer(),
    "unk_char.dat": dic.unknown_dictionary.character_definition.character_category_map,
    "unk_compat.dat": dic.unknown_dictionary.character_definition.compatible_category_map,
    "unk_invoke.dat": dic.unknown_dictionary.character_definition.invoke_definition_map.toBuffer()
  };
  const files = {};
  for (const name of FILES) {
    const value = typed[name];
    const raw = Buffer.from(new Uint8Array(value.buffer || value, value.byteOffset || 0, value.byteLength));
    files[name] = zlib.gzipSync(raw, { level: 9 });
  }
  return files;
}

function tokenizerFrom(files) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "imprint-ipadic-"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(folder, `${name}.gz`), body);
  return new Promise((resolve, reject) => kuromoji.builder({ dicPath: folder }).build((error, tokenizer) => {
    fs.rmSync(folder, { recursive: true, force: true });
    if (error) reject(error);
    else resolve(tokenizer);
  }));
}

// JMdict's verb and adjective classes, each with an IPADIC word of the same
// class whose conjugated rows a new word borrows.
const CLASS = {
  "Ichidan verb": ["一段", "食べる"], "Godan verb with 'ru' ending": ["五段・ラ行", "走る"], "Godan verb with 'su' ending": ["五段・サ行", "話す"],
  "Godan verb with 'ku' ending": ["五段・カ行イ音便", "書く"], "Godan verb with 'u' ending": ["五段・ワ行促音便", "買う"],
  "Godan verb with 'mu' ending": ["五段・マ行", "読む"], "Godan verb with 'tsu' ending": ["五段・タ行", "待つ"],
  "Godan verb with 'gu' ending": ["五段・ガ行", "泳ぐ"], "Godan verb with 'bu' ending": ["五段・バ行", "遊ぶ"],
  "adjective (keiyoushi)": [null, null]
};
const katakana = text => text.replace(/[ぁ-ゖ]/g, character => String.fromCharCode(character.charCodeAt(0) + 0x60));

// JMdict verbs and i-adjectives the IPA dictionary cannot read, written as
// IPADIC rows: each borrows every conjugated row of a template word of its
// class, at a cost typical of that class rather than the template's own.
function extraRows(jmdictRows, plain) {
  const read = file => seedLines(file).map(line => line.split(","));
  const verbs = read("Verb.csv");
  const adjectives = read("Adj.csv");
  const known = new Set();
  for (const file of seedCsvs()) for (const cells of read(file)) known.add(cells[10]);
  const template = (rows, base, type) => {
    const all = rows.filter(cells => cells[10] === base && (!type || cells[8] === type) && cells[0].startsWith(base.slice(0, -1)));
    const head = all.find(cells => cells[9] === "基本形");
    return { rows: all, cost: Number(head[3]), reading: head[11] };
  };
  const median = list => list.sort((left, right) => left - right)[Math.floor(list.length / 2)];
  const typicalCost = (rows, type) => median(rows.filter(cells => cells[8] === type && cells[9] === "基本形").map(cells => Number(cells[3])));
  const templates = {};
  for (const [type, base] of Object.values(CLASS)) if (type) templates[type] = { ...template(verbs, base, type), typical: typicalCost(verbs, type) };
  templates["形容詞・アウオ段"] = { ...template(adjectives, "高い"), typical: typicalCost(adjectives, "形容詞・アウオ段") };
  templates["形容詞・イ段"] = { ...template(adjectives, "美味しい"), typical: typicalCost(adjectives, "形容詞・イ段") };
  // Only words the dictionary cannot already read: one the plain analyzer
  // parses into known words (涙＋もろい, 悪く＋なる) is a phrase or compound it
  // handles, and adding it would swallow sentences.
  const unknownTo = word => plain.tokenize(word).some(token => token.word_type === "UNKNOWN");
  const lines = [];
  const added = [];
  for (const row of jmdictRows) {
    const headword = row.h;
    const reading = row.r || "";
    if (!headword || known.has(headword) || /^[ぁ-ゟ]+$/.test(headword) || !reading) continue;
    // Phrases (気をつける) and forms the analyzer splits on purpose (食べられる,
    // 分かんない) are not words to add.
    if (/[をがにはへ]/.test(headword) || /[ぁ-ゟ].*[一-鿿゠-ヿ]/.test(headword)) continue;
    if (/(?:られる|させる|せる|れる)$/.test(headword) && known.has(headword.replace(/(?:られる|させる|せる|れる)$/, "る"))) continue;
    if (/ない$/.test(headword)) continue;
    if (!unknownTo(headword)) continue;
    const kind = (row.p || []).map(part => CLASS[part]).find(Boolean);
    if (!kind) continue;
    const type = kind[0] || (/[いしじ]い$/.test(reading) && /しい$/.test(headword) ? "形容詞・イ段" : "形容詞・アウオ段");
    const model = templates[type];
    if (!model || headword.slice(-1) !== model.rows[0][10].slice(-1)) continue;
    const modelStem = model.rows[0][10].slice(0, -1);
    const modelReadingStem = model.reading.slice(0, -1);
    const stem = headword.slice(0, -1);
    const readingStem = katakana(reading).slice(0, -1);
    for (const cells of model.rows) {
      const ending = cells[0].slice(modelStem.length);
      const readingEnding = cells[11].slice(modelReadingStem.length);
      lines.push([stem + ending, cells[1], cells[2], Number(cells[3]) - model.cost + model.typical, ...cells.slice(4, 10),
        headword, readingStem + readingEnding, readingStem + readingEnding].join(","));
    }
    known.add(headword);
    added.push(headword);
  }
  return { lines, added };
}

// One row per JMdict entry is enough; the same row is filed under each of
// its spellings in the pack.
async function buildIpadic(jmdictRows = []) {
  const plain = await tokenizerFrom(buildFiles());
  const { lines, added } = extraRows(jmdictRows, plain);
  const files = buildFiles(lines);
  return { files, words: added.length, rows: lines.length };
}

module.exports = { buildIpadic, FILES };
