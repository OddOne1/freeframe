"""Search over saved clips: what matches, and what comes close.

The caller passes the clips the reader may see; this module only orders
them, so it can never widen what anyone has access to. Pure Python over a few
thousand short texts, no database.

A clip is an `exact` hit when every word of the query is in it (whole word
or the start of one). It is `close` when only part of the query is, when a
word is there spelled slightly differently ("Hirsher" finds "Hirscher"), when
the local AI says the meaning is near, or, if few clips match exactly, when it
shares its topics or speaker with one that does. Exact hits always come first.

── Search by meaning ─────────────────────────────────────────────────────
`services/ai_search.rank_texts(query, [(id, text)]) -> [(id, score)] | None`
belongs to the local AI, as do `warm_texts` and `MEANING_CUTOFF`. It is
optional: missing, switched off or failing, search is what is described above
without it.
"""
from __future__ import annotations

import difflib
import logging
import re
import unicodedata
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)

#: Weight of a word found in each field.
WEIGHTS = {"title": 3.0, "speaker": 3.0, "topics": 2.5, "lists": 2.0, "transcript": 1.0}
#: A word that only starts with the query word, or is only spelled like it.
PREFIX_FACTOR, FUZZY_FACTOR = 0.8, 0.5
#: Shortest query word that may match as a prefix / with a typo.
PREFIX_MIN, FUZZY_MIN = 3, 4
FUZZY_RATIO = 0.8
#: Share of the query's words a partial match needs.
PARTIAL_MIN = 0.5
#: Related clips are added only while there are fewer exact hits than this.
RELATED_BELOW = 6
#: Lowest `rank_texts` score (0..1) that counts as near in meaning, when the
#: local AI does not name its own (`ai_search.MEANING_CUTOFF`).
MEANING_MIN = 0.40

#: Words too common to search for, unless the query is nothing else.
STOPWORDS = frozenset(
    "a an and are as at be by for from in is it of on or that the this to was with "
    "am auf aus bei das dem den der des die ein eine einen einer es fur im ist mit "
    "oder und vom von zu zum zur".split()
)


@dataclass
class Doc:
    id: object
    title: str = ""
    speaker: str = ""
    topics: list = field(default_factory=list)
    lists: list = field(default_factory=list)
    transcript: str = ""

    def text(self) -> str:
        """What the local AI embeds."""
        return ". ".join(
            p for p in (self.title, self.speaker, ", ".join(self.topics), self.transcript) if p
        )


@dataclass(frozen=True)
class Match:
    id: object
    kind: str  # "exact" | "close"
    score: float


def words(text: str) -> list:
    """Lowercased words without accents: "Kitzbühel" and "kitzbuhel" are one."""
    folded = unicodedata.normalize("NFKD", (text or "").casefold())
    return re.findall(r"\w+", "".join(c for c in folded if not unicodedata.combining(c)))


def query_words(q: str) -> list:
    found = list(dict.fromkeys(words(q)))
    return [w for w in found if w not in STOPWORDS] or found


def _spellings(term: str, vocabulary) -> set:
    """Words of the vocabulary spelled nearly like `term`."""
    if len(term) < FUZZY_MIN or term.isdigit():
        return set()
    near = [w for w in vocabulary if abs(len(w) - len(term)) <= 2 and len(w) >= FUZZY_MIN]
    return set(difflib.get_close_matches(term, near, n=8, cutoff=FUZZY_RATIO))


def _by_meaning(q: str, docs) -> dict:
    """{id: score} from the local AI; {} whenever it has nothing to say."""
    try:
        from . import ai_search
    except ImportError:
        return {}
    try:
        ranked = ai_search.rank_texts(q, [(d.id, d.text()) for d in docs])
    except Exception:
        logger.warning("Search by meaning failed; keyword results only", exc_info=True)
        return {}
    cutoff = getattr(ai_search, "MEANING_CUTOFF", MEANING_MIN)
    return {i: float(s) for i, s in ranked or [] if s >= cutoff}


def warm(doc: Doc) -> None:
    """Have the AI ready for this text before anybody searches. A clip is
    saved whether or not this works."""
    try:
        from .ai_search import warm_texts
    except ImportError:
        return
    try:
        warm_texts([doc.text()])
    except Exception:
        logger.warning("Could not queue a clip for search by meaning", exc_info=True)


def search(q: str, docs) -> list:
    """[Match], best first: every exact hit, then the close ones."""
    docs = list(docs)
    terms = query_words(q)
    if not terms or not docs:
        return []

    indexed = []
    vocabulary = set()
    for d in docs:
        fields = {
            "title": set(words(d.title)),
            "speaker": set(words(d.speaker)),
            "topics": set(words(" ".join(d.topics))),
            "lists": set(words(" ".join(d.lists))),
            "transcript": set(words(d.transcript)),
        }
        indexed.append((d, fields))
        vocabulary.update(*fields.values())

    # What each query word stands for: {word: factor}. Another spelling is
    # considered only when nobody uses the word as typed.
    stands_for = {}
    for t in terms:
        found = {t: 1.0} if t in vocabulary else {}
        if len(t) >= PREFIX_MIN:
            for w in vocabulary:
                if w != t and w.startswith(t):
                    found[w] = PREFIX_FACTOR
        stands_for[t] = found or {w: FUZZY_FACTOR for w in _spellings(t, vocabulary)}

    exact, close = {}, {}
    for d, fields in indexed:
        score, hit, fuzzy = 0.0, 0, False
        for found in stands_for.values():
            best = 0.0
            for name, present in fields.items():
                for w in found.keys() & present:
                    value = WEIGHTS[name] * found[w]
                    if value > best:
                        best = value
            if best:
                hit += 1
                score += best
                fuzzy = fuzzy or max(found.values()) <= FUZZY_FACTOR
        if hit == len(terms) and not fuzzy:
            exact[d.id] = score
        elif hit and hit / len(terms) >= PARTIAL_MIN:
            close[d.id] = score * hit / len(terms)

    for i, s in _by_meaning(q, docs).items():
        if i in exact:
            exact[i] += s
        else:
            close[i] = close.get(i, 0.0) + s * WEIGHTS["title"]

    if exact and len(exact) < RELATED_BELOW:
        topics, speakers = set(), set()
        for d in docs:
            if d.id in exact:
                topics.update(t.casefold() for t in d.topics)
                if d.speaker:
                    speakers.add(d.speaker.casefold())
        for d in docs:
            if d.id in exact or d.id in close:
                continue
            shared = len(topics & {t.casefold() for t in d.topics})
            same_speaker = bool(d.speaker) and d.speaker.casefold() in speakers
            if shared or same_speaker:
                close[d.id] = 0.1 * shared + (0.05 if same_speaker else 0.0)

    order = {d.id: n for n, d in enumerate(docs)}

    def ranked(found, kind):
        return [Match(i, kind, s) for i, s in
                sorted(found.items(), key=lambda kv: (-kv[1], order[kv[0]]))]

    return ranked(exact, "exact") + ranked(close, "close")
