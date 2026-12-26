# Still translation model notices

Still offers two optional English translation packs from the [Argos Translate package index](https://github.com/argosopentech/argospm-index/blob/main/index.json). The files listed here are unmodified copies of the upstream archives, including their original README files and credits. The SHA-256 digests identify the complete downloads.

| Pack | Original file | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| Simplified Chinese → English 1.9 | [translate-zh_en-1_9.argosmodel](https://argos-net.com/v1/translate-zh_en-1_9.argosmodel) | 74,481,402 | `62e7af5a3a48b530e47b7b3e5c78c2de79073ecd815750d2bf3ab35b4a67da2d` |
| Korean → English 1.1 | [translate-ko_en-1_1.argosmodel](https://argos-net.com/v1/translate-ko_en-1_1.argosmodel) | 118,852,077 | `6da8f3db6ca40f42b1875570a1c06856f6e17c7ef62845d85de217ba548c1471` |

## Translation models

**Chinese.** Argos Open Technologies converted and packaged the [OPUS-MT](https://github.com/Helsinki-NLP/OPUS-MT-train) Chinese-to-English model. Its original model is licensed under [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). Still made no further changes. The package credits Jörg Tiedemann and Santhosh Thottingal, [*OPUS-MT – Building open translation services for the World*](https://aclanthology.org/2020.eamt-1.61/), EAMT 2020.

**Korean.** Argos Open Technologies trained this model with [OPUS](https://opus.nlpl.eu/) data and dictionary entries from Wiktionary via [Wiktextract](https://github.com/tatuylonen/wiktextract). The original README credits CCAligned (El-Kishky et al., 2020), WikiMatrix (Schwenk et al., 2019) and OpenSubtitles2016 (Lison and Tiedemann, 2016).

**Argos contributions.** Argos Open Technologies, LLC makes its own model training and packaging work available under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/). This applies to the Korean model and the Argos packaging work. The [maintainer’s model-by-model license statement](https://community.libretranslate.com/t/model-licenses-for-argos-translate/2442) identifies the Chinese model as an OPUS-MT conversion. Third-party components retain their respective terms.

## Stanza resources in the original archives

Both archives contain a Stanza resource index and a pretrained tokenizer. The Stanford NLP Group provides these [Stanza language packs](https://stanfordnlp.github.io/stanza/performance.html) under the [Open Data Commons Attribution License 1.0](https://opendatacommons.org/licenses/by/1-0/) to the extent of the rights held by The Trustees of Leland Stanford Junior University.

The tokenizers correspond to these Universal Dependencies treebanks, each licensed under [Creative Commons Attribution-ShareAlike 4.0 International](https://creativecommons.org/licenses/by-sa/4.0/).

- `stanza/zh-hans/tokenize/gsdsimp.pt` — [UD Chinese GSDSimp](https://universaldependencies.org/treebanks/zh_gsdsimp/), contributed by Peng Qi and Koichi Yasuoka.
- `stanza/ko/tokenize/gsd.pt` — [UD Korean GSD](https://universaldependencies.org/treebanks/ko_gsd/), contributed by Ryan McDonald, Joakim Nivre, Daniel Zeman, Jinho Choi, Na-Rae Han, Jena Hwang and Jayeol Chun.

The archive contents are provided without warranty. No endorsement of Still by the original authors or licensors is implied.
