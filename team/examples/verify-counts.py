"""Offline English acceptance fixture. Never execute a submitted program."""
import re
import sys

# Each clause must associate an unambiguous count with exactly one label.
PAIR = re.compile(
    r"(?:(?P<count>[0-9]+) rows? for (?P<label>[A-Z]/[a-z]+)|"
    r"(?P<key>[A-Z]/[a-z]+): (?P<n>[0-9]+) rows?)"
)


def counts_ok(line, expected):
    seen = {}
    for part in re.split(r"[,;] | and ", line.removesuffix(".")):
        match = PAIR.fullmatch(part)
        if not match:
            return False
        key = match["label"] or match["key"]
        if key in seen:
            return False
        seen[key] = match["count"] or match["n"]
    return seen == {key: str(count) for key, count in expected.items()}


if __name__ == "__main__":
    expected = {"A/open": 23, "D/open": 37, "A/done": 2, "B/open": 2, "C/open": 0}
    valid = [f"{key}: {n} rows" for key, n in expected.items()]
    reverse = [f"{n} rows for {key}" for key, n in expected.items()]
    for fields in (valid, reverse, valid[:2]+reverse[2:]):
        assert counts_ok("; ".join(fields)+".", expected)
        for i, key in enumerate(expected):
            for replacement in ("", f"{key}: 99 rows", f"not {fields[i]}", "failed", fields[i]+" and "+fields[i]):
                assert not counts_ok("; ".join(fields[:i]+[replacement]+fields[i+1:]), expected)
            assert not counts_ok("; ".join(fields[:i]+fields[i+1:]), expected)
    assert not counts_ok(", ".join(valid) + "; ERROR", expected)
    assert not counts_ok(", ".join(valid) + "\n", expected)
    print("3 equivalent translations accepted, 92 incorrect samples rejected")
