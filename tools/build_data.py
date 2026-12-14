"""Download all London roads with time-conditional access restrictions from OpenStreetMap
(Overpass API) and write a compact data/london.json for the app. Run nightly by GitHub Actions."""
import json, os, sys, time, urllib.parse, urllib.request
from datetime import datetime, timezone

BBOX = (51.28, -0.52, 51.70, 0.34)  # Greater London (S, W, N, E)
KEYS = r"^(access|vehicle|motor_vehicle|motorcar|goods|taxi)(:forward|:backward)?:conditional$"
KEEP = r"^(access|vehicle|motor_vehicle|motorcar|goods|taxi)(:forward|:backward)?(:conditional)?$"
MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]
QUERY = f'[out:json][timeout:300];way["highway"][~"{KEYS}"~"."]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});out tags geom;'

def fetch():
    import re
    last = None
    for attempt in range(6):
        for url in MIRRORS:
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": QUERY}).encode(),
                                             headers={"User-Agent": "ltn-nav-data-builder (github.com/tnakamura-uk/ltn-nav)"})
                with urllib.request.urlopen(req, timeout=360) as r:
                    j = json.loads(r.read().decode("utf-8"))
                if "elements" not in j or (j.get("remark") and "error" in j["remark"].lower()):
                    raise RuntimeError(j.get("remark", "no elements"))
                print(f"ok from {url}: {len(j['elements'])} ways")
                return j["elements"], re
            except Exception as e:  # try the next mirror
                last = e
                print(f"attempt {attempt + 1} {url}: {e}", file=sys.stderr)
        time.sleep(60 * (attempt + 1))
    raise SystemExit(f"all mirrors failed: {last}")

def main():
    elements, re = fetch()
    keep = re.compile(KEEP)
    ways = []
    for e in elements:
        geom = e.get("geometry") or []
        if len(geom) < 2:
            continue
        tags = e.get("tags", {})
        ways.append([e["id"], tags.get("name") or tags.get("ref") or "",
                     {k: v for k, v in tags.items() if keep.match(k)},
                     [[round(g["lat"], 6), round(g["lon"], 6)] for g in geom]])
    ways.sort(key=lambda w: w[0])
    if len(ways) < 100:  # something went wrong; keep the previous file
        raise SystemExit(f"only {len(ways)} ways - refusing to overwrite data")
    os.makedirs("data", exist_ok=True)
    path = "data/london.json"
    old = None
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = json.load(f).get("ways")
    if old == ways:
        print("no change")
        return
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"), "bbox": BBOX, "ways": ways},
                  f, ensure_ascii=False, separators=(",", ":"))
    print(f"wrote {len(ways)} ways")

if __name__ == "__main__":
    main()
