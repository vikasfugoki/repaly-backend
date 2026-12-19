# Finding rows or passages by words, for sheets.py and knowledge.py. Plain word matching, no AI and no AWS here.

import re
import unicodedata


def fold(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold().strip()


def words_of(text: str) -> list[str]:
    # \w alone would cut Hindi words at their vowel signs
    return list(dict.fromkeys(re.findall(r"[^\W_]+(?:[\u0300-\u036f\u0900-\u0dff]+[^\W_]*)*", fold(text))))


def spots(texts: list[str], word: str) -> set[int]:
    # which of the texts (folded) have the word. A part of a word counts only when none has the whole word ("ring" is
    # not "earrings")
    stem = word[:-1] if len(word) > 3 and word.endswith("s") else word  # earrings -> earring
    whole = re.compile(rf"(?<!\w){re.escape(stem)}s?(?!\w)")
    hits = {i for i, text in enumerate(texts) if stem in text}
    return {i for i in hits if whole.search(texts[i])} or hits


def best(rows: list[list[str]], words: list[str]) -> tuple[list[list[str]], list[str]]:
    # (rows with the most of the words, best first; words no row has). A word few rows have counts more than one that
    # many have
    texts = [fold(" ".join(row)) for row in rows]
    matched, scores, unknown = [0] * len(rows), [0.0] * len(rows), []
    for word in words:
        hits = spots(texts, word)
        if not hits:
            unknown.append(word)
        for i in hits:
            matched[i] += 1
            scores[i] += len(rows) / len(hits)
    most = max(matched, default=0)
    order = sorted((i for i in range(len(rows)) if matched[i] and matched[i] >= (most + 1) // 2),
                   key=lambda i: (-matched[i], -scores[i], i))
    return [rows[i] for i in order], unknown
