

def choose(group, quotes):
    base = quotes.get(group["underlying"], {}).get("price")
    if not base or base <= 0:
        return []
    legs = []
    for side in ("C", "P"):
        candidates = []
        for code, kind, strike in group["options"]:
            price = quotes.get(code, {}).get("price")
            if kind == side and (strike-base)*(1 if side=="C" else -1)>0 and price and 10 < price < 100:
                candidates.append((price, code))
        if not candidates:
            return []
        legs.append(max(candidates)[1])
    return legs


