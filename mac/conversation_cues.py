"""Turn common English chat shorthand into speakable words and delivery cues."""
import regex as re

WORDS = {
    "omg": "oh my God", "idk": "I don’t know", "brb": "be right back",
    "btw": "by the way", "tbh": "to be honest", "ty": "thank you",
    "tysm": "thank you so much", "ikr": "I know, right", "imo": "in my opinion",
    "rn": "right now", "nvm": "never mind", "jk": "just kidding",
}
TOKENS = re.compile(r"https?://\S+|[\w.+-]+@[\w.-]+\.\w+|\b(?:" +
                    "|".join([*WORDS, "lol"]) + r")\b", re.I)
EMOJI = re.compile(r"\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u20e3")

def spoken_text(text):
    text = "".join(" " if EMOJI.search(cluster) else cluster
                   for cluster in re.findall(r"\X", text))
    def expand(match):
        key = match.group().lower()
        return "" if key == "lol" else WORDS.get(key, match.group())
    text = " ".join(TOKENS.sub(expand, text).split())
    if not any(c.isalnum() for c in text):
        return ""
    text = re.sub(r" +([,.!?])", r"\1", text)
    # A typed question often omits its final question mark.
    if not re.search(r"[.!?]$", text) and re.match(
        r"^(who|what|when|where|why|how|can|could|would|will|do|does|did|is|are|was|were|have|has)\b",
        text, re.I
    ):
        text += "?"
    return text


def delivery_direction(text):
    """Choose a restrained speaking style from the words and punctuation."""
    if re.search(r"\b(sorry|condolences|my sympathy|that (?:sounds|is) (?:hard|awful|terrible))\b", text, re.I):
        return "A gentle and sympathetic conversational voice, with natural pauses."
    if re.search(r"\b(wonderful|fantastic|so happy|great news|congratulations|amazing)\b", text, re.I):
        return "A delighted conversational voice, warm and naturally expressive."
    if text.rstrip().endswith("?"):
        return "A friendly conversational voice, asking a question with natural expression."
    return "A warm, relaxed conversational voice, with natural pauses and expression."
