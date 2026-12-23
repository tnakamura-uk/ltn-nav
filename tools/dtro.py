"""Turn the Department for Transport's D-TRO full extract (official traffic regulation orders) into
roads in the same shape as tools/build_data.py makes from OpenStreetMap, so the app needs no new format.

Only orders that stop a car from driving along a road are kept: road closures (e.g. roadworks),
prohibited access (e.g. low traffic neighbourhoods, school streets), no entry, motor vehicles prohibited,
pedestrian zones and bus gates. Parking, speed limits and turn bans are left out.

Each kept road gets OpenStreetMap-style tags, e.g. {"motor_vehicle:conditional": "no @ (Mo-Fr 07:00-09:00)"},
plus "dtro" (kind of order) and "dtro:ref" (order reference). Credentials come from DTRO_CLIENT_ID and
DTRO_CLIENT_SECRET; they are never printed."""
import csv, hashlib, json, os, re, string, subprocess, sys, tempfile
from datetime import datetime, timedelta

KINDS = {
    "miscRoadClosure": "closure",
    "movementOrderProhibitedAccess": "access",
    "bannedMovementNoEntry": "noentry",
    "motorVehiclesProhibited": "closure",
    "miscPedestrianZone": "pedestrian",
    "miscBusGate": "busgate",
}
DAYS = {"monday": "Mo", "tuesday": "Tu", "wednesday": "We", "thursday": "Th", "friday": "Fr", "saturday": "Sa", "sunday": "Su"}
MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
# vehicles whose own restriction does not stop a car or a van
NOT_CARS = {"heavyGoodsVehicle", "bus", "lightRailTram", "pedalCycle", "motorcycle", "soloMotorcycle", "horseDrawnVehicle",
            "caravan", "trackedLayingVehicle", "agriculturalVehicle", "coach", "largeCar"}
EXEMPTION_OK = {"bus", "pedalCycle", "emergencyServicesVehicle", "ambulance", "policeVehicle", "fireEngine",
                "lightRailTram", "motorcycle", "soloMotorcycle", "horseDrawnVehicle"}

_proj = None


def to_wgs84(x, y):
    global _proj
    if _proj is None:
        from pyproj import Transformer
        _proj = Transformer.from_crs(27700, 4326, always_xy=True)
    lon, lat = _proj.transform(x, y)
    return [round(lat, 6), round(lon, 6)]


def lines_of(wkt):
    """WKT (British National Grid) -> list of polylines in [lat, lon]."""
    m = re.match(r"\s*(?:SRID=(\d+);)?\s*([A-Z]+)\s*(.*)$", wkt or "", re.S)
    if not m:
        return []
    srid, kind, body = m.group(1) or "27700", m.group(2), m.group(3)
    out = []
    for ring in re.findall(r"\(([^()]+)\)", body):
        pts = []
        for pair in ring.split(","):
            nums = pair.split()
            if len(nums) < 2:
                continue
            x, y = float(nums[0]), float(nums[1])
            pts.append(to_wgs84(x, y) if srid == "27700" else [round(y, 6), round(x, 6)])
        if kind == "POINT" and len(pts) == 1:
            pts = pts * 2
        if len(pts) >= 2:
            out.append(pts)
    return out


def place_geometry(p):
    for key, inner in (("linearGeometry", "linestring"), ("pointGeometry", "point"), ("polygon", "polygon")):
        g = p.get(key)
        if isinstance(g, dict) and isinstance(g.get(inner), str):
            return g[inner], g.get("direction")
    return None, None


def as_list(x):
    return x if isinstance(x, list) else ([x] if x is not None else [])


def conditions(reg):
    """All leaf conditions of a regulation (old 'condition' and new 'conditionSet' layouts), with negate flags."""
    out = []

    def walk(c, neg):
        if not isinstance(c, dict):
            return
        n = neg ^ bool(c.get("negate"))
        if "conditions" in c:
            for x in as_list(c["conditions"]):
                walk(x, n)
        if "conditionSet" in c:
            for x in as_list(c["conditionSet"]):
                walk(x, n)
        if any(k in c for k in ("timeValidity", "vehicleCharacteristics", "accessCondition", "permitCondition", "nonVehicularRoadUserCondition")):
            out.append((c, n))

    for key in ("condition", "conditionSet"):
        for c in as_list(reg.get(key)):
            walk(c, False)
    return out


def parse_dt(s):
    try:
        return datetime.fromisoformat(str(s)[:19])
    except Exception:
        return None


def ohdate(d):
    return f"{d.year} {MONTHS[d.month - 1]} {d.day:02d}"


def hhmm(s, end=False):
    s = str(s or "")[:5]
    if not re.match(r"^\d\d:\d\d$", s):
        return None
    if end and s in ("23:59", "00:00"):
        return "24:00"
    return s


def absolute_range(a, b):
    """Continuous period a..b as opening_hours rules."""
    if b <= a:
        return []
    end = b.strftime("%H:%M")
    end = "24:00" if end == "23:59" else end
    if a.date() == b.date():
        return [f"{ohdate(a)} {a:%H:%M}-{end}"]
    rules = [f"{ohdate(a)} {a:%H:%M}-24:00"]
    first, last = a.date() + timedelta(days=1), b.date() - timedelta(days=1)
    if first <= last:
        rules.append(f"{ohdate(first)}-{ohdate(last)} 00:00-24:00")
    if end != "00:00":
        rules.append(f"{ohdate(b)} 00:00-{end}")
    return rules


def day_ranges(days):
    """['Mo','Tu','We','Fr'] -> 'Mo-We,Fr'"""
    order = list(DAYS.values())
    idx = sorted({order.index(d) for d in days})
    runs, start = [], idx[0]
    for a, b in zip(idx, idx[1:] + [None]):
        if b != a + 1:
            runs.append(order[start] if start == a else f"{order[start]}{'-' if a - start > 1 else ','}{order[a]}")
            start = b
    return ",".join(runs)


def time_rules(tv, now):
    """One timeValidity -> (opening_hours rules, ends_at). None rules means 'at all times'."""
    start, end = parse_dt(tv.get("start")), parse_dt(tv.get("end"))
    rules, ph_off = [], False
    for ex in as_list(tv.get("exceptionPeriod")):
        for sd in as_list(ex.get("recurringSpecialDay") if isinstance(ex, dict) else None):
            if isinstance(sd, dict) and sd.get("specialDayType") == "publicHoliday":
                ph_off = True
    recurring = False
    for vp in as_list(tv.get("validPeriod")):
        if not isinstance(vp, dict):
            continue
        days = []
        for r in as_list(vp.get("recurringDayWeekMonthPeriod")):
            days += [DAYS[d] for d in as_list(r.get("applicableDay") if isinstance(r, dict) else None) if d in DAYS]
        times = []
        for t in as_list(vp.get("recurringTimePeriodOfDay")):
            if isinstance(t, dict):
                a, b = hhmm(t.get("startTimeOfPeriod")), hhmm(t.get("endTimeOfPeriod"), True)
                if a and b:
                    times.append(f"{a}-{b}")
        ps, pe = parse_dt(vp.get("startOfPeriod")), parse_dt(vp.get("endOfPeriod"))
        if days or times:
            recurring = True
            day = day_ranges(days) if days and len(set(days)) < 7 else ""
            tim = ",".join(times) if times and times != ["00:00-24:00"] else ""
            spec = " ".join(x for x in (day, tim) if x) or "00:00-24:00"
            if pe and pe > (ps or pe) and (pe - (ps or pe)).days < 400:
                spec = f"{ohdate(ps or now)}-{ohdate(pe)} {spec}"
            rules.append(spec)
        elif ps and pe:
            rules += absolute_range(ps, pe)
    if not rules and start and end:
        rules = absolute_range(start, end)
    elif rules and recurring and end and not any(r[:4].isdigit() for r in rules) and (end - now).days < 400:
        rules = [f"{ohdate(start or now)}-{ohdate(end)} {r}" for r in rules]
    if ph_off and rules:
        rules.append("PH off")
    if rules == ["00:00-24:00"]:
        rules = None
    return rules, end


def convert_record(data, now):
    """One D-TRO record -> list of (key, name, tags, line)."""
    src = data.get("source") if isinstance(data, dict) else None
    if not isinstance(src, dict) or src.get("actionType") in ("fullRevoke", "partialRevoke"):
        return []
    out = []
    for pi, prov in enumerate(as_list(src.get("provision"))):
        if not isinstance(prov, dict) or prov.get("actionType") in ("fullRevoke", "partialRevoke"):
            continue
        for ri, reg in enumerate(as_list(prov.get("regulation"))):
            if not isinstance(reg, dict):
                continue
            kind = KINDS.get(((reg.get("generalRegulation") or {}).get("regulationType")) or "")
            if not kind:
                continue
            value, key, ok, rules, ends, taxi_ok, timed, always = "no", "motor_vehicle", True, [], None, False, False, False
            for c, neg in conditions(reg):
                vc = c.get("vehicleCharacteristics")
                if isinstance(vc, dict):
                    vts = set(as_list(vc.get("vehicleType")))
                    if neg:
                        if "taxi" in vts:
                            taxi_ok = True
                        if vts - EXEMPTION_OK - {"taxi"} - {"goodsVehicle"}:
                            value = "permit"  # cars are among the exempt vehicles: show as 'permitted vehicles only'
                        if "goodsVehicle" in vts:
                            value = "delivery"
                    elif vts and vts <= NOT_CARS:
                        ok = False  # e.g. HGVs only
                    elif vts == {"goodsVehicle"}:
                        key = "goods"
                ac = c.get("accessCondition")
                if isinstance(ac, dict):
                    t = " ".join(as_list(ac.get("accessConditionType"))).lower()
                    if "loading" in t or "delivery" in t:
                        value = "delivery"
                    elif "access" in t or "destination" in t:
                        value = "destination"
                if isinstance(c.get("permitCondition"), dict) and not neg:
                    value = "permit"
                tv = c.get("timeValidity")
                if isinstance(tv, dict) and not neg:
                    timed = True
                    r, e = time_rules(tv, now)
                    if e and e < now:
                        ok = False  # already over
                    if r is None:
                        always = True
                    else:
                        rules += r
                    ends = e if not ends or (e and e > ends) else ends
            if not ok or not rules or always:
                # Orders in force at all times (one-way 'no entry', permanent filters, pedestrian streets) are
                # already part of the road map that routing and navigation apps use; repeating them here
                # only blocked main roads and warned drivers who were driving legally.
                continue
            cond = "; ".join(dict.fromkeys(rules))
            tags = {f"{key}:conditional": f"{value} @ ({cond})", "dtro": kind,
                    "dtro:ref": str(prov.get("reference") or src.get("reference") or "")[:60]}
            if taxi_ok:
                tags["taxi"] = "yes"
            if ends:
                tags["dtro:end"] = ends.strftime("%Y-%m-%dT%H:%M")
            for qi, place in enumerate(as_list(prov.get("regulatedPlace"))):
                if not isinstance(place, dict) or place.get("type") == "diversionRoute":
                    continue
                wkt, _ = place_geometry(place)
                name = re.sub(r"\s+-\s+side of road:.*$", "", str(place.get("description") or "")).strip()
                name = string.capwords(name.lower())[:80] if name.isupper() else name[:80]
                if re.search(r"enter a street name|not provided", name, re.I):
                    name = ""
                for li, line in enumerate(lines_of(wkt)):
                    out.append((f"{src.get('reference')}|{pi}|{ri}|{qi}|{li}", name, tags, line))
    return out


def stable_id(key):
    return -int(hashlib.sha1(key.encode()).hexdigest()[:12], 16)  # negative: never clashes with OSM way ids


def ways_from_csv(path, now=None):
    now = now or datetime.now()
    csv.field_size_limit(sys.maxsize)
    ways, kinds, records = {}, {}, 0
    with open(path, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            records += 1
            text = row.get("Data") or ""
            if not any(k in text for k in KINDS):
                continue
            try:
                data = json.loads(text)
            except Exception:
                continue
            for key, name, tags, line in convert_record(data, now):
                wid = stable_id(key)
                ways[wid] = [wid, name, tags, line]
                kinds[tags["dtro"]] = kinds.get(tags["dtro"], 0) + 1
    print(f"D-TRO: {records} records, {len(ways)} roads kept {kinds}")
    return sorted(ways.values(), key=lambda w: w[0])


def download(dest):
    """Fetch the full extract with the stored credentials. Returns False (and says why) if it cannot."""
    cid = re.sub(r"[\s\"']", "", os.environ.get("DTRO_CLIENT_ID", ""))
    sec = re.sub(r"[\s\"']", "", os.environ.get("DTRO_CLIENT_SECRET", ""))
    if not cid or not sec:
        print("D-TRO: no credentials, skipped")
        return False
    with tempfile.TemporaryDirectory() as tmp:
        tok = os.path.join(tmp, "t.json")
        code = subprocess.run(["curl", "-s", "-o", tok, "-w", "%{http_code}", "-K", "-", "-d", "grant_type=client_credentials",
                               "https://dtro.dft.gov.uk/v1/oauth-generator"],
                              input=f'user = "{cid}:{sec}"\n', capture_output=True, text=True).stdout
        if code != "200":
            print(f"D-TRO: token request failed (HTTP {code})")
            return False
        token = json.load(open(tok))["access_token"]
        print(f"::add-mask::{token}")
        link = os.path.join(tmp, "l.txt")
        code = subprocess.run(["curl", "-s", "-o", link, "-w", "%{http_code}", "-K", "-", "https://dtro.dft.gov.uk/v1/dtros/all"],
                              input=f'header = "Authorization: Bearer {token}"\n', capture_output=True, text=True).stdout
        if code != "200":
            print(f"D-TRO: extract link failed (HTTP {code})")
            return False
        t = open(link).read().strip()
        url = json.loads(t) if t.startswith('"') else t
        code = subprocess.run(["curl", "-s", "-L", "-o", dest, "-w", "%{http_code}", url], capture_output=True, text=True).stdout
        if code != "200":
            print(f"D-TRO: extract download failed (HTTP {code})")
            return False
    print(f"D-TRO: extract {os.path.getsize(dest) // 1_000_000} MB")
    return True


if __name__ == "__main__":  # python tools/dtro.py extract.csv  -> prints a summary and a few converted roads
    w = ways_from_csv(sys.argv[1])
    for x in w[:5]:
        print(json.dumps(x)[:400])
