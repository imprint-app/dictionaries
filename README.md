# Imprint dictionaries

Dictionary packs for the Imprint browser extension, rebuilt every week from
their upstream sources and published as release assets. The extension reads
`catalog.json` from the latest release and downloads only the packs a learner
asks for.

The latest catalog is always at:

```
https://github.com/imprint-app/dictionaries/releases/latest/download/catalog.json
```

## Packs and sources

| Pack | Languages | Source | Licence |
|---|---|---|---|
| `jmdict` | Japanese → English | [JMdict](https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project), Electronic Dictionary Research and Development Group (EDRDG) | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| `cedict-zh` | Chinese → English | [CC-CEDICT](https://cc-cedict.org/wiki/), MDBG | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| `cedict-en` | English → Chinese | CC-CEDICT, reverse index | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| `oewn` | English → English | [Open English WordNet](https://en-word.net/), Global WordNet Association | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| `jmdict-es` | Japanese → Spanish | JMdict's Spanish glosses, from the full `JMdict.gz` | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| `krdict-en`, `krdict-zh`, `krdict-ja`, `krdict-es` | Korean → English, Chinese, Japanese, Spanish | [Korean Basic Dictionary](https://krdict.korean.go.kr/) (한국어기초사전), National Institute of Korean Language, from its monthly full export | [CC BY-SA 2.0 KR](https://creativecommons.org/licenses/by-sa/2.0/kr/) |
| `wiktionary-es`, `wiktionary-fr` | Spanish → English, French → English | The Spanish and French entries of the English [Wiktionary](https://en.wiktionary.org/), as extracted by [Kaikki](https://kaikki.org/) | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| `english-forms` | English (any reference) | What each English word form is a form of (`went` → `go`), from the "form of" senses of the English Wiktionary as extracted by Kaikki. No meanings: the learner's own dictionary explains the base | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| `ipadic` | Japanese (any reference) | The Japanese analyzer's dictionary: kuromoji's binary [IPADIC](https://github.com/taku910/mecab/tree/master/mecab-ipadic), rebuilt from the IPADIC seed with the JMdict verbs and i-adjectives IPADIC lacks (ググる, エモい). Twelve files, kept under the names kuromoji reads | IPADIC licence; JMdict additions CC BY-SA 4.0 |

An inflected form in a Wiktionary pack (Spanish `fue`, French `irai`) has no
definitions of its own: its row names the word it is a form of (`b`) and how
(`g`, "third-person singular preterite indicative of ir"), and the extension
shows that word's meaning.

`oewn` rows also carry `dp`, the part of speech of each definition, so an
English form can lead with its own part (went: go the verb).

The packs are adaptations of these works and are redistributed under the same
licences. Each pack keeps its source's credit wherever it is shown.

## Format

Each pack is 64 gzipped JSON shards, `<pack>-00.json.gz` to `<pack>-3f.json.gz`.
A word is found in the shard given by an FNV-1a hash of its NFKC form, modulo 64.

The extension downloads each pack as one file, `<pack>.imprintpack`: the same
64 shards end to end behind a small index, so a download is one request and
one checksum.

```
"IMPK" | uint32 big-endian header length | header JSON (UTF-8) | shards
header: { "format": "imprint-pack", "version": 1, "id": "...", "shards": { "00": [offset, length], ... } }
```

Offsets count from the first byte after the header. `catalog.json` lists every
pack with its languages, source, licence, version and entry count, and the
`url`, size in `bytes` and `sha256` of its `.imprintpack` file.

## Building

```
node scripts/build.mjs dist
```

Requires Node 20 or newer. The release workflow runs this every Monday and can
be started by hand from the Actions tab.

For a local run, `IMPRINT_ONLY` builds some sources only (`jmdict`, `cedict`,
`oewn`, `jmdict-es`, `krdict`, `wiktionary`, comma-separated), and each
`IMPRINT_*_URL` may point at a file already downloaded:

```
IMPRINT_ONLY=krdict IMPRINT_KRDICT_URL=./krdict.zip node scripts/build.mjs dist
```

## Licence

The build scripts are MIT licensed (see `LICENSE`). The dictionary data is not;
it keeps the licence of its source, listed above.
