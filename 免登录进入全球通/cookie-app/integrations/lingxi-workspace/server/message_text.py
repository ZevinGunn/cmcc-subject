"""从文字流剔除官方内联卡片；不向前端或文字存储暴露卡片载荷。"""
import re
import html


def _label(value, maximum=300):
    if not isinstance(value, str):
        return ""
    return html.unescape(re.sub(r"<[^>]*>", "", value)).strip()[:maximum]


def public_card(value):
    """只读 DTO 的再次校验；绝不转发卡片 URL、加密内容或操作参数。"""
    if not isinstance(value, dict):
        return None
    kind, title = value.get("kind"), _label(value.get("title"), 120)
    if kind == "suggestion" and title:
        return {"kind": kind, "title": title}
    if kind == "summary" and title:
        return {"kind": kind, "title": title, "text": _label(value.get("text"), 700)}
    if kind == "comparison":
        items = []
        source = value.get("items")
        for item in (source if isinstance(source, list) else [])[:12]:
            if not isinstance(item, dict):
                continue
            label, amount = _label(item.get("label"), 80), item.get("value")
            if label and isinstance(amount, (int, float, str)) and re.fullmatch(r"-?\d{1,12}(?:\.\d{1,4})?", str(amount)):
                items.append({"label": label, "value": str(amount)})
        if items:
            return {"kind": kind, "title": title or "数据对比", "items": items}
    return None


def summarize_card(kind, content):
    if not isinstance(content, dict):
        return None
    if kind == "Bubble":
        return public_card({"kind": "suggestion", "title": content.get("txt")})
    title, summary = _label(content.get("cardName"), 120), _label(content.get("llmSummary"), 700)
    data = content.get("data")
    if str(content.get("cardNumber")) == "8080" and isinstance(data, dict) and isinstance(data.get("x"), list) and isinstance(data.get("y"), list):
        return public_card({"kind": "comparison", "title": title, "items": [{"label": x, "value": y} for x, y in zip(data["x"][:12], data["y"][:12])]})
    return public_card({"kind": "summary", "title": title or ("官方信息" if summary else ""), "text": summary})


class CardTextFilter:
    def __init__(self):
        self.pending = ''
        self.in_card = False

    def feed(self, text):
        self.pending += text
        result = []
        while self.pending:
            if self.in_card:
                closing = re.search(r'</card\s*>', self.pending, re.I)
                if closing:
                    self.pending = self.pending[closing.end():]
                    self.in_card = False
                    continue
                tail = self.pending[self.pending.rfind('<'):] if '<' in self.pending else ''
                self.pending = tail if tail and ('</card>'.startswith(tail.lower()) or re.fullmatch(r'</card\s*', tail, re.I)) else ''
                return ''.join(result)
            opening = re.search(r'<card(?:\s[^>]*)?>', self.pending, re.I)
            if opening:
                result.append(self.pending[:opening.start()])
                self.pending = self.pending[opening.end():]
                self.in_card = True
                continue
            start = self.pending.rfind('<')
            tail = self.pending[start:] if start >= 0 else ''
            if tail and ('<card>'.startswith(tail.lower()) or re.match(r'<card\s', tail, re.I)):
                result.append(self.pending[:start])
                self.pending = tail
                if len(tail) > 1024:
                    # 异常的超长卡片起始标签按隐藏内容处理。
                    self.pending, self.in_card = '', True
            else:
                result.append(self.pending)
                self.pending = ''
            break
        return ''.join(result)

    def finish(self):
        remaining = '' if self.in_card else self.pending
        self.pending = ''
        return remaining


def public_message(value):
    filtered = CardTextFilter()
    source = value.get('cards')
    cards = [card for raw in (source if isinstance(source, list) else [])[:24] if (card := public_card(raw))]
    return {**value, 'output': filtered.feed(value.get('output', '')) + filtered.finish(), 'cards': cards}
