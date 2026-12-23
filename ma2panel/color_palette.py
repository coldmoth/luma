import re

MAX_CUSTOM_COLORS = 24

def normalize_custom_colors(raw, *, strict: bool = False) -> list[str]:
    if not isinstance(raw, list):
        if strict:
            raise ValueError("custom_colors must be a list")
        return []
    result = []
    for value in raw:
        if not isinstance(value, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", value.strip()):
            if strict:
                raise ValueError("invalid custom color")
            continue
        value = value.strip().lower()
        if value not in result and len(result) < MAX_CUSTOM_COLORS:
            result.append(value)
    return result
