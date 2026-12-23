"""Download roads with time-conditional access restrictions from OpenStreetMap (Overpass API)
and from the Department for Transport's official D-TRO orders (tools/dtro.py), one file per region,
plus data/regions.json listing them. Run nightly by GitHub Actions.
A region whose OpenStreetMap download fails keeps its previous file; if D-TRO fails, each region keeps
its previous official roads. The run only fails if every region fails."""
import json, os, re, sys, tempfile, time, urllib.parse, urllib.request
from datetime import datetime, timezone

# id, English name, Japanese name, bbox (S, W, N, E). Boxes are generous and may overlap.
REGIONS = [
    ("london", "London", "ロンドン", (51.28, -0.52, 51.70, 0.34)),
    ("south-east", "South East England", "イングランド南東部", (50.55, -1.95, 52.20, 1.45)),
    ("east", "East of England", "イングランド東部", (51.45, -0.75, 53.00, 1.80)),
    ("south-west", "South West England", "イングランド南西部", (49.85, -5.75, 52.15, -1.45)),
    ("west-midlands", "West Midlands", "ウェスト・ミッドランズ", (51.80, -3.25, 53.25, -1.15)),
    ("east-midlands", "East Midlands", "イースト・ミッドランズ", (51.95, -2.05, 53.65, 0.40)),
    ("yorkshire", "Yorkshire and the Humber", "ヨークシャー・ハンバー", (53.30, -2.60, 54.60, 0.20)),
    ("north-west", "North West England", "イングランド北西部", (52.90, -3.70, 55.20, -1.90)),
    ("north-east", "North East England", "イングランド北東部", (54.10, -2.70, 55.85, -0.75)),
    ("wales", "Wales", "ウェールズ", (51.35, -5.35, 53.45, -2.65)),
    ("scotland", "Scotland", "スコットランド", (54.60, -7.70, 58.70, -0.70)),
]
KEYS = r"^(access|vehicle|motor_vehicle|motorcar|goods|taxi)(:forward|:backward)?:conditional$"
KEEP = re.compile(r"^(access|vehicle|motor_vehicle|motorcar|goods|taxi)(:forward|:backward)?(:conditional)?$")
MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]


def fetch(bbox):
    query = f'[out:json][timeout:300];way["highway"][~"{KEYS}"~"."]({bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]});out tags geom;'
    last = None
    for attempt in range(3):
        for url in MIRRORS:
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": query}).encode(),
                                             headers={"User-Agent": "ltn-nav-data-builder (github.com/tnakamura-uk/ltn-nav)"})
                with urllib.request.urlopen(req, timeout=360) as r:
                    j = json.loads(r.read().decode("utf-8"))
                if "elements" not in j or (j.get("remark") and "error" in j["remark"].lower()):
                    raise RuntimeError(j.get("remark", "no elements"))
                return j["elements"], url
            except Exception as e:  # try the next mirror
                last = e
                print(f"  attempt {attempt + 1} {url}: {e}", file=sys.stderr)
        time.sleep(60 * (attempt + 1))
    raise RuntimeError(f"all mirrors failed: {last}")


def tiles(bbox, dlat=0.8, dlon=1.2):
    """Split a box into tiles no bigger than dlat x dlon degrees (small queries survive busy servers)."""
    s, w, n, e = bbox
    rows = max(1, -(-round((n - s) * 1000) // round(dlat * 1000)))
    cols = max(1, -(-round((e - w) * 1000) // round(dlon * 1000)))
    hs, ws = (n - s) / rows, (e - w) / cols
    return [(round(s + i * hs, 4), round(w + j * ws, 4), round(s + (i + 1) * hs, 4), round(w + (j + 1) * ws, 4))
            for i in range(rows) for j in range(cols)]


def fetch_region(bbox):
    """All roads in the box, fetched tile by tile. Raises if any tile fails, so a region is never half-updated."""
    found, used = {}, set()
    parts = tiles(bbox)
    for k, tile in enumerate(parts):
        if k:
            time.sleep(5)
        elements, url = fetch(tile)
        used.add(url)
        for e in elements:
            found[e["id"]] = e
    print(f"  {len(parts)} tile(s)")
    return list(found.values()), ", ".join(sorted(used))


def compact(elements):
    ways = []
    for e in elements:
        geom = e.get("geometry") or []
        if len(geom) < 2:
            continue
        tags = e.get("tags", {})
        ways.append([e["id"], tags.get("name") or tags.get("ref") or "",
                     {k: v for k, v in tags.items() if KEEP.match(k)},
                     [[round(g["lat"], 6), round(g["lon"], 6)] for g in geom]])
    ways.sort(key=lambda w: w[0])
    return ways


def official_ways():
    """All D-TRO roads, or None if they could not be fetched (then each region keeps its previous ones)."""
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import dtro
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "extract.csv")
            if not dtro.download(path):
                return None
            return dtro.ways_from_csv(path)
    except Exception as e:
        print(f"D-TRO: failed ({e.__class__.__name__}: {e})")
        return None


def in_box(line, bbox):
    s, w, n, e = bbox
    return any(s <= p[0] <= n and w <= p[1] <= e for p in line)


def main():
    sys.stdout.reconfigure(line_buffering=True)  # show progress in the Actions log as it happens
    os.makedirs("data", exist_ok=True)
    official = official_ways()
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    meta_path = "data/regions.json"
    old_meta = {}
    if os.path.exists(meta_path):
        with open(meta_path, encoding="utf-8") as f:
            old_meta = {r["id"]: r for r in json.load(f).get("regions", [])}
    regions, ok = [], 0
    for i, (rid, en, ja, bbox) in enumerate(REGIONS):
        path = f"data/{rid}.json"
        entry = {"id": rid, "name": {"en": en, "ja": ja}, "file": path, "bbox": list(bbox)}
        if i:
            time.sleep(20)  # be gentle with the public servers
        print(f"{rid}:")
        try:
            elements, url = fetch_region(bbox)
            ways = compact(elements)
            print(f"  {len(ways)} ways from {url}")
            if rid == "london" and len(ways) < 100:
                raise RuntimeError(f"only {len(ways)} ways - suspicious, keeping previous file")
            old = None
            if os.path.exists(path):
                with open(path, encoding="utf-8") as f:
                    old = json.load(f)
            if official is not None:
                extra = [w for w in official if in_box(w[3], bbox)]
            else:  # D-TRO unavailable tonight: keep the official roads we had
                extra = [w for w in (old or {}).get("ways", []) if w[0] < 0]
            print(f"  {len(extra)} official (D-TRO) roads")
            n_official = len(extra)
            ways = ways + extra
            if old and old.get("ways") == ways:
                print("  no change")
                generated = old.get("generated", now)
            else:
                generated = now
                with open(path, "w", encoding="utf-8") as f:
                    json.dump({"generated": now, "bbox": list(bbox), "ways": ways}, f, ensure_ascii=False, separators=(",", ":"))
            entry.update({"ways": len(ways), "official": n_official, "generated": generated})
            ok += 1
        except Exception as e:
            print(f"  FAILED: {e}", file=sys.stderr)
            prev = old_meta.get(rid)
            if not prev or not os.path.exists(path):
                continue  # nothing to offer for this region yet
            if official is not None:  # keep yesterday's OpenStreetMap roads but refresh the official ones
                with open(path, encoding="utf-8") as f:
                    old = json.load(f)
                extra = [w for w in official if in_box(w[3], bbox)]
                ways = [w for w in old.get("ways", []) if w[0] > 0] + extra
                if ways != old.get("ways"):
                    with open(path, "w", encoding="utf-8") as f:
                        json.dump({"generated": old.get("generated", now), "bbox": list(bbox), "ways": ways}, f, ensure_ascii=False, separators=(",", ":"))
                print(f"  kept previous OpenStreetMap roads, {len(extra)} official (D-TRO) roads refreshed")
                entry.update({"ways": len(ways), "official": len(extra), "generated": old.get("generated", now)})
                regions.append(entry)
                ok += 1
                continue
            entry.update({"ways": prev.get("ways", 0), "official": prev.get("official", 0), "generated": prev.get("generated")})
        regions.append(entry)
    if not ok:
        raise SystemExit("every region failed")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump({"regions": regions}, f, ensure_ascii=False, indent=1)
    print(f"done: {ok}/{len(REGIONS)} regions updated")


if __name__ == "__main__":
    main()
