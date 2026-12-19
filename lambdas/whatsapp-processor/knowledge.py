# What the seller wrote about the business, when it is long: articles from the dashboard and the long fields of the
# business details form. A little goes into the prompt as it is. With more, the AI only gets the titles and looks up the
# passages it needs (TOOL_NAME, search), so nothing is cut off and the prompt stays small.

import math
import re

import settings
from text_search import fold, spots, words_of

TOOL_NAME = "search_knowledge"

RULES = """
- What <knowledge> and search_knowledge say are facts too, like the business details."""

SEARCH_RULES = """
- The business has written down more than you see here: <knowledge_titles> lists it. Before you say you don't know
  something, that the business doesn't have or do it, or that the team will get back, look it up with search_knowledge.
  If what you find doesn't answer the question, search once more with other words. Not finding something is not a no:
  never tell the customer the business doesn't offer it unless it is written there."""


# after the passages: otherwise the AI takes "nothing about it" for "they don't do it"
NOT_WRITTEN = """\
(These words are in no article: {words}. If what you found answers the question all the same, in other words or with a
general rule, answer from it. If it doesn't, you don't know the answer, which is not a no.)"""


def prompt(articles: list[dict]) -> tuple[str, str, bool]:
    # (extra rules, text for the prompt, whether the AI must search for the rest). articles: [{"title", "text"}]
    if not articles:
        return "", "", False
    if sum(len(a["title"]) + len(a["text"]) for a in articles) <= settings.KNOWLEDGE_PROMPT_CHARS:
        parts = [f"## {a['title']}\n{a['text']}" for a in articles]
        return RULES, "<knowledge>\n" + "\n\n".join(parts) + "\n</knowledge>", False
    titles = "\n".join(f"- {a['title']}" for a in articles)
    return RULES + SEARCH_RULES, f"<knowledge_titles>\n{titles}\n</knowledge_titles>", True


def tool(articles: list[dict]) -> dict:
    return {"type": "function", "function": {
        "name": TOOL_NAME,
        "description": "Finds what the business has written about something: policies, products, services, questions.",
        "parameters": {
            "type": "object",
            "properties": {
                "words": {"type": "string", "description": "What to look for, in the language of the titles, with other "
                                                           "words for the same thing and short forms written out: "
                                                           "\"cod cash on delivery payment\"."},
                "article": {"type": "string", "enum": list(dict.fromkeys(a["title"] for a in articles)),
                            "description": "Only to look in one article."}},
            "required": ["words"]}}}


def about(articles: list[dict], text: str) -> str:
    # the few passages that fit a skill best, so that its steps are never followed without the policy they are about
    passages = [(a["title"], passage) for a in articles for passage in passages_of(a["text"])]
    return "\n\n".join(f"[{title}]\n{passage}" for title, passage in _best(passages, words_of(text))[:2])


def not_written(articles: list[dict], words: list[str]) -> list[str]:  # those of the words that are in no article
    texts = [fold(f"{a['title']} {a['text']}") for a in articles]
    return [word for word in words if not spots(texts, word)]


def search(articles: list[dict], wanted: dict) -> str:
    within = fold(str(wanted.get("article") or ""))
    chosen = [a for a in articles if fold(a["title"]) == within] or articles
    passages = [(a["title"], text) for a in chosen for text in passages_of(a["text"])]
    words = words_of(str(wanted.get("words") or ""))
    found = _best(passages, words) if words else passages
    if not found and chosen is not articles:  # the wrong article was picked: look everywhere
        return search(articles, {"words": wanted.get("words")})
    if not found:
        return "Nothing found for these words. Titles: " + ", ".join(a["title"] for a in articles)
    unknown = not_written(articles, words)
    lines, left = [], settings.KNOWLEDGE_RESULT_CHARS
    for title, text in found[: settings.KNOWLEDGE_RESULTS]:
        left -= len(text)
        if lines and left < 0:
            break
        lines.append(f"[{title}]\n{text}")
    if unknown:
        lines.append(NOT_WRITTEN.format(words=", ".join(unknown)))
    return "\n\n".join(lines)


def _best(passages: list[tuple[str, str]], words: list[str]) -> list[tuple[str, str]]:
    # best first. A word few passages have counts more; one that is only in the title of the article counts half, as
    # every passage of the article has it
    titles, texts = [fold(title) for title, _ in passages], [fold(text) for _, text in passages]
    scores = [0.0] * len(passages)
    for word in words:
        in_text, in_title = spots(texts, word), spots(titles, word)
        worth = math.log(1 + len(passages) / max(1, len(in_text | in_title)))
        for i in in_text | in_title:
            scores[i] += worth if i in in_text else worth / 2
    top = max(scores, default=0)
    return [passages[i] for i in sorted(range(len(passages)), key=lambda i: (-scores[i], i)) if scores[i] > top / 4]


def passages_of(text: str) -> list[str]:
    # paragraphs, short ones put together and long ones cut at a line, a sentence or a space
    passages: list[str] = []
    for paragraph in re.split(r"\n\s*\n", text):
        for piece in _pieces(paragraph.strip()):
            if passages and len(passages[-1]) + len(piece) + 1 <= settings.KNOWLEDGE_PASSAGE_CHARS:
                passages[-1] += "\n" + piece
            else:
                passages.append(piece)
    return passages


def _pieces(paragraph: str) -> list[str]:
    size, pieces = settings.KNOWLEDGE_PASSAGE_CHARS, []
    while len(paragraph) > size:
        head = paragraph[:size]
        cut = next((at for at in (head.rfind(mark) + 1 for mark in ("\n", ". ", "। ", " ")) if at > size // 2), size)
        pieces.append(paragraph[:cut].strip())
        paragraph = paragraph[cut:].strip()
    return pieces + [paragraph] if paragraph else pieces
