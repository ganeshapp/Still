// The Rust owner validates model files, serializes access and controls the
// lifetime of the loaded model. No C++ exceptions can cross this C interface.
#include <ctranslate2/translator.h>
#include <sentencepiece_processor.h>

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace {
using Pieces = std::vector<std::string>;
using Batch = std::vector<Pieces>;

constexpr std::string_view space_marker = "▁";
constexpr size_t max_tokens = 96;

// A link or emphasis tag can separate a parenthesis or a period from the
// surrounding sentence. Do not ask a neural model to translate punctuation,
// an English sentence, or a number: it can invent words for those inputs.
bool has_source_text(std::string_view text) {
    // Valid UTF-8 sorts by code point. Only compare complete three/four-byte
    // sequences representing Han, Hangul syllables or Hangul jamo.
    for (size_t i = 0; i + 3 <= text.size(); ++i) {
        if (static_cast<unsigned char>(text[i]) < 0xe0) continue;
        const auto c = text.substr(i, 3);
        if ((c >= "\u3400" && c <= "\u9fff") || (c >= "\uf900" && c <= "\ufaff") ||
            (c >= "\uac00" && c <= "\ud7ff") || (c >= "\u1100" && c <= "\u11ff") ||
            (c >= "\u3130" && c <= "\u318f") || (c >= "\ua960" && c <= "\ua97f"))
            return true;
        if (text.substr(i, 4) >= "\U00020000" && text.substr(i, 4) <= "\U000323af")
            return true;
    }
    return false;
}

// The bilingual networks are trained on sentences. Translating a whole
// paragraph in a single sequence can skip the end even below the token limit.
size_t sentence_end(std::string_view text) {
    for (size_t i = 0; i < text.size(); ++i) {
        auto rest = text.substr(i);
        size_t bytes = 0;
        if (rest.front() == '\n' ||
            ((rest.front() == '.' || rest.front() == '!' || rest.front() == '?') &&
             (rest.size() == 1 || std::strchr(" \t\n\r", rest[1])))) {
            bytes = 1;
        } else if (rest.substr(0, 3) == "。" || rest.substr(0, 3) == "！" ||
                   rest.substr(0, 3) == "？") {
            bytes = 3;
        }
        if (!bytes) continue;
        size_t end = i + bytes;
        while (end < text.size()) {
            const auto next = text.substr(end, 3);
            if (next != "”" && next != "’" && next != "」" && next != "』" &&
                next != "。" && next != "！" && next != "？") break;
            end += next.size();
        }
        return end;
    }
    return text.size();
}

// For an unusually long sentence, prefer a clause break or a word boundary.
// The hard limit always falls between SentencePiece tokens. Every token is fed
// to the model exactly once, without cutting UTF-8 or discarding the tail.
void append_chunks(Batch& batch, const Pieces& pieces) {
    for (size_t start = 0; start < pieces.size();) {
        size_t end = std::min(pieces.size(), start + max_tokens);
        if (end < pieces.size()) {
            size_t word = 0;
            for (size_t i = end; i > start + max_tokens / 2; --i) {
                const auto& p = pieces[i - 1];
                if (p == "," || p == "，" || p == ";" || p == "；" || p == "、") {
                    end = i;
                    word = 0;
                    break;
                }
                if (!word && pieces[i].compare(0, space_marker.size(), space_marker) == 0)
                    word = i;
            }
            if (word) end = word;
        }
        batch.emplace_back(pieces.begin() + start, pieces.begin() + end);
        start = end;
    }
}

struct Model {
    sentencepiece::SentencePieceProcessor tokenizer;
    ctranslate2::Translator translator;

    explicit Model(const std::string& root)
        : translator(root + "/model", ctranslate2::Device::CPU, ctranslate2::ComputeType::FLOAT32,
                     {0}, false, ctranslate2::ReplicaPoolConfig{1}) {
        if (!tokenizer.Load(root + "/sentencepiece.model").ok())
            throw std::runtime_error("The translation tokenizer is missing or damaged.");
    }

    // Return the literal text retained before, between and after this
    // passage's consecutive entries in the shared batch.
    std::vector<std::string> encode(std::string_view input, Batch& sentences) {
        const size_t initial_size = sentences.size();
        std::vector<std::string> literals(1);
        for (auto rest = input; !rest.empty();) {
            const size_t end = sentence_end(rest);
            const auto sentence = rest.substr(0, end);
            rest.remove_prefix(end);
            if (!has_source_text(sentence)) {
                literals.back().append(sentence);
                continue;
            }
            Pieces pieces;
            if (!tokenizer.Encode(sentence, &pieces).ok() || pieces.empty())
                throw std::runtime_error("Unable to read this passage.");
            append_chunks(sentences, pieces);
            literals.resize(sentences.size() - initial_size + 1);
        }
        return literals;
    }

    std::string decode(const std::vector<std::string>& literals,
                       const std::vector<ctranslate2::TranslationResult>& results,
                       size_t& cursor, size_t output_limit) {
        std::string output = literals.front();
        for (size_t index = 1; index < literals.size(); ++index) {
            const auto& result = results.at(cursor++);
            std::string text;
            if (result.output().size() >= output_limit ||
                !tokenizer.Decode(result.output(), &text).ok())
                throw std::runtime_error("Unable to translate this passage completely.");
            // Some English tokens in the shared vocabulary are unknown to the
            // source tokenizer. Decode its byte pieces first, then any markers.
            for (size_t i = 0; (i = text.find(space_marker, i)) != std::string::npos; ++i)
                text.replace(i, space_marker.size(), " ");
            const auto first = text.find_first_not_of(" \t\r\n");
            if (first == std::string::npos || text.find('\0') != std::string::npos)
                throw std::runtime_error("The model returned an unreadable passage.");
            const auto last = text.find_last_not_of(" \t\r\n");
            if (!output.empty() && !std::strchr(" \t\r\n", output.back())) output += ' ';
            output.append(text, first, last - first + 1);
            const auto& literal = literals[index];
            if (!literal.empty() && !std::strchr(" \t\r\n", literal.front())) output += ' ';
            output += literal;
        }
        return output;
    }

    std::vector<std::string> translate(const char* const* inputs, size_t count) {
        Batch sentences;
        std::vector<std::vector<std::string>> passages;
        for (size_t i = 0; i < count; ++i) {
            if (!inputs[i] || !*inputs[i] || std::strlen(inputs[i]) > 16384)
                throw std::invalid_argument("Invalid translation request.");
            passages.push_back(encode(inputs[i], sentences));
        }
        ctranslate2::TranslationOptions options;
        options.max_input_length = 0;
        options.beam_size = 3;
        options.replace_unknowns = true;
        options.no_repeat_ngram_size = 4;
        options.max_decoding_length = 256;
        std::vector<ctranslate2::TranslationResult> results;
        if (!sentences.empty()) results = translator.translate_batch(sentences, options, 8);
        if (results.size() != sentences.size())
            throw std::runtime_error("The model returned an incomplete passage.");

        size_t cursor = 0;
        std::vector<std::string> output;
        for (const auto& literals : passages)
            output.push_back(decode(literals, results, cursor, options.max_decoding_length));
        return output;
    }
};
}  // namespace

extern "C" void* still_model_open(const char* root, char** error) noexcept {
    if (!error) return nullptr;
    *error = nullptr;
    try {
        if (!root || !*root) throw std::invalid_argument("Missing model directory.");
        return new Model(root);
    } catch (const std::exception& e) {
        *error = ::strdup(e.what());
    } catch (...) {
        *error = ::strdup("Unable to open this language pack.");
    }
    return nullptr;
}

extern "C" int still_model_translate(void* handle, const char* input, char** result) noexcept {
    if (!result) return 1;
    *result = nullptr;
    try {
        if (!handle) throw std::invalid_argument("Invalid translation request.");
        const auto texts = static_cast<Model*>(handle)->translate(&input, 1);
        *result = ::strdup(texts.front().c_str());
        return *result ? 0 : 1;
    } catch (const std::exception& e) {
        *result = ::strdup(e.what());
    } catch (...) {
        *result = ::strdup("Unable to translate this passage.");
    }
    return 1;
}

// The caller supplies count slots, one per input. A failed batch transfers
// no allocations to Rust, even when a later strdup runs out of memory.
extern "C" int still_model_translate_batch(void* handle, const char* const* inputs,
                                            size_t count, char** results) noexcept {
    if (!results || count == 0 || count > 8) return 1;
    std::fill_n(results, count, nullptr);
    if (!handle || !inputs) return 1;
    try {
        const auto texts = static_cast<Model*>(handle)->translate(inputs, count);
        for (size_t i = 0; i < count; ++i) {
            results[i] = ::strdup(texts[i].c_str());
            if (!results[i]) throw std::bad_alloc();
        }
        return 0;
    } catch (...) {
        for (size_t i = 0; i < count; ++i) {
            std::free(results[i]);
            results[i] = nullptr;
        }
        return 1;
    }
}

extern "C" void still_model_close(void* handle) noexcept {
    delete static_cast<Model*>(handle);
}

extern "C" void still_model_free(char* text) noexcept {
    std::free(text);
}
