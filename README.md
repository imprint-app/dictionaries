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

## Licence

The build scripts are MIT licensed (see `LICENSE`). The dictionary data is not;
it keeps the licence of its source, listed above.
