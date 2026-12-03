#!/usr/bin/env python3
"""Turn a Moveworks "Raw Interactions" CSV export into knowledge-gap datasets.

Usage: python3 build_datasets.py <raw_interactions.csv> <output_dir>

Writes seven JSON files ({rows, meta}) for the Moveworks Knowledge Gaps dashboard:
summary, weekly, domains, topics, gaps, content, questions. User emails and user IDs are
never written. Field meanings follow
https://docs.moveworks.com/ai-assistant/assistant-insights/raw-interactions

Definitions
- Knowledge question: a Free-form Text interaction where the assistant cited a
  knowledge document, or where Enterprise Search was considered but not served
  and no other skill (lookup, ticket, approval...) took the request instead.
- ServiceNow KB / SharePoint only: answered, citing at least one ServiceNow
  kb_article / only SharePoint documents.
- Weak answer: documents were cited but the response says it could not find
  the answer.
- No article found: Enterprise Search is in "Unsuccessful Plugins" and no
  knowledge document was cited (a catalog form may still have been offered).
- Escalated: the same conversation, at or after the question, reached Smart
  Handoff, a live agent, a Get Help click, or a filed ticket form.
"""
import collections
import csv
import datetime
import json
import os
import re
import sys
from urllib.parse import parse_qs, unquote, urlparse

NIL = ("<nil>", "n/a", "")
NEGATIVE = re.compile(
    r"(did not find|didn.t find|could not find|couldn.t find|unable to find|not able to find"
    r"|no (relevant|specific) (information|results|resources)|I.m unsure how to help"
    r"|don.t have (enough )?information|did not (return|locate)|couldn.t locate|no results)",
    re.I,
)
PASSIVE = {"Smart Handoff", "Forms", "Start Live Agent Chat", "Enterprise Search"}
OUTCOMES = ["ServiceNow KB", "SharePoint only", "Weak answer", "No article found"]
KEYS = {"ServiceNow KB": "snow_kb", "SharePoint only": "sharepoint_only",
        "Weak answer": "weak", "No article found": "no_article"}
DOMAIN_NAMES = {"n/a": "Unclassified", "OTHER": "Other", "PROCUREMENT": "Procurement",
                "TRAVEL_AND_EXPENSE": "Travel & Expense", "FACILITY": "Facilities",
                "BIOSTATISTICS": "Biostatistics", "LEGAL": "Legal", "FINANCE": "Finance",
                "PAYROLL": "Payroll"}


def split(value):
    return [] if value in NIL else [x.strip() for x in value.split(",") if x.strip()]


def urls(row):
    return re.findall(r"https?://[^,\s]+", row["Content Item URL"])


def is_kb(url):
    return "service-now" in url and "kb_article" in url


def escalation(row):
    """How this interaction escalated, or "" if it did not."""
    served, content, kind = split(row["Plugin Served"]), row["Interaction Content"], row["Interaction Type"]
    if "Start Live Agent Chat" in served or content == "Start agent chat":
        return "Live agent chat"
    if "Smart Handoff" in served:
        return "Smart Handoff"
    if kind == "Link Click" and content in ("GET HELP", "OTHER HELP"):
        return "Get Help click"
    if kind == "UI Form Submission" and row["Ticket Type"] != "n/a":
        return "Ticket form submitted"
    return ""


def clip(text, limit):
    text = " ".join(text.split())
    return text[:limit] + ("..." if len(text) > limit else "")


def outcome(row):
    cited = urls(row)
    if cited:
        if NEGATIVE.search(row["Bot Response"]):
            return "Weak answer"
        return "ServiceNow KB" if any(is_kb(u) for u in cited) else "SharePoint only"
    if "Enterprise Search" in split(row["Unsuccessful Plugins"]):
        if set(split(row["Plugin Served"])) <= PASSIVE:
            return "No article found"
    return None


def pct(part, whole):
    return round(100 * part / whole) if whole else 0


def main(src, out_dir):
    with open(src, newline="", encoding="utf-8-sig") as fh:
        rows = sorted(csv.DictReader(fh), key=lambda r: r["Timestamp"])
    convs = collections.defaultdict(list)
    for r in rows:
        convs[r["Conversation ID"]].append(r)

    questions, typed = [], []
    for r in rows:
        if r["Interaction Type"] != "Free-form Text":
            continue
        oc = outcome(r)
        later = [x for x in convs[r["Conversation ID"]] if x["Timestamp"] >= r["Timestamp"]]
        via = next((e for e in map(escalation, later) if e), "")
        if oc:
            result = oc
        elif "Enterprise Search" in split(r["Unsuccessful Plugins"]):
            result = "Handled by another plugin"
        else:
            result = "No knowledge search"
        docs = [n.strip() for n in r["Content Item Name"].split(",") if n.strip() not in NIL]
        typed.append({
            "id": r["Interaction ID"], "conversation": r["Conversation ID"],
            "time": r["Timestamp"][:16].replace("T", " "),
            "domain": DOMAIN_NAMES.get(r["Conversation Domain"], r["Conversation Domain"]),
            "topics": ", ".join(split(r["Conversation Topics"])) or "Untagged",
            "question": clip(r["Interaction Content"], 500), "reply": clip(r["Bot Response"], 700),
            "result": result, "knowledge": "Yes" if oc else "No",
            "plugins_served": ", ".join(split(r["Plugin Served"])) or "None",
            "plugins_unsuccessful": ", ".join(split(r["Unsuccessful Plugins"])) or "None",
            "document_links": len(urls(r)),
            "kb_links": sum(is_kb(u) for u in urls(r)),
            "cited": clip("; ".join(dict.fromkeys(docs)), 300) or "None",
            "escalated_via": via or "No", "department": r["User Department"],
        })
        if not oc:
            continue
        day = datetime.date.fromisoformat(r["Timestamp"][:10])
        questions.append({
            "row": r, "outcome": oc, "escalated": bool(via),
            "date": day.isoformat(),
            "week": (day - datetime.timedelta(days=day.weekday())).isoformat(),
            "domain": DOMAIN_NAMES.get(r["Conversation Domain"], r["Conversation Domain"]),
            "topics": split(r["Conversation Topics"]),
            "form_offered": "Forms" in split(r["Plugin Served"]),
        })

    def tally(items):
        c = collections.Counter(q["outcome"] for q in items)
        n = len(items)
        gap = c["Weak answer"] + c["No article found"]
        rec = {"questions": n}
        rec.update({KEYS[o]: c[o] for o in OUTCOMES})
        rec.update({"gaps": gap, "gap_pct": pct(gap, n)})
        return rec

    total = tally(questions)
    answered = [q for q in questions if q["outcome"] in ("ServiceNow KB", "SharePoint only")]
    all_urls = [u for r in rows for u in urls(r)]
    kb_urls = [u for u in all_urls if is_kb(u)]
    summary = dict(total)
    summary.update({
        "period_start": rows[0]["Timestamp"][:10], "period_end": rows[-1]["Timestamp"][:10],
        "interactions": len(rows),
        "free_form": sum(r["Interaction Type"] == "Free-form Text" for r in rows),
        "excluded": len(typed) - len(questions),
        "excluded_other_plugin": sum(t["result"] == "Handled by another plugin" for t in typed),
        "excluded_no_search": sum(t["result"] == "No knowledge search" for t in typed),
        "answered": len(answered), "answered_pct": pct(len(answered), len(questions)),
        "snow_share_of_answered_pct": pct(total["snow_kb"], len(answered)),
        "answered_escalated": sum(q["escalated"] for q in answered),
        "answered_escalated_pct": pct(sum(q["escalated"] for q in answered), len(answered)),
        "gap_form_offered": sum(q["form_offered"] for q in questions if q["outcome"] == "No article found"),
        "citations": len(all_urls), "citations_snow_kb": len(kb_urls),
        "citations_snow_kb_pct": pct(len(kb_urls), len(all_urls)),
        "kb_articles_cited": len({u.split("sys_id=")[-1][:32] for u in kb_urls}),
        "sharepoint_docs_cited": len({u for u in all_urls if not is_kb(u)}),
    })

    def grouped(key, label):
        buckets = collections.defaultdict(list)
        for q in questions:
            for k in (q[key] if isinstance(q[key], list) else [q[key]]):
                buckets[k].append(q)
        out = []
        for k, items in buckets.items():
            rec = {label: k}
            rec.update(tally(items))
            out.append(rec)
        return out

    weekly = sorted(grouped("week", "week"), key=lambda r: r["week"])
    domains = sorted(grouped("domain", "domain"), key=lambda r: -r["questions"])
    topics = [t for t in grouped("topics", "topic") if t["gaps"] >= 2]
    topics.sort(key=lambda r: (-r["gaps"], -r["questions"]))

    gaps = []
    for i, q in enumerate(q for q in questions if q["outcome"] in ("Weak answer", "No article found")):
        r = q["row"]
        text = " ".join(r["Interaction Content"].split())
        gaps.append({
            "id": "g%04d" % i, "date": q["date"], "domain": q["domain"],
            "topics": ", ".join(q["topics"]) or "Untagged", "outcome": q["outcome"],
            "question": text[:220] + ("..." if len(text) > 220 else ""),
            "department": r["User Department"],
            "form_offered": "Yes" if q["form_offered"] else "No",
            "escalated": "Yes" if q["escalated"] else "No",
        })
    gaps.sort(key=lambda g: g["date"], reverse=True)

    by_url = {}
    for q in questions:
        r = q["row"]
        names, links = r["Content Item Name"].split(","), r["Content Item URL"].split(",")
        aligned = len(names) == len(links)
        for pos, u in enumerate(links):
            if not u.startswith("http"):
                continue
            item = by_url.setdefault(u, {"names": collections.Counter(), "qs": {}})
            if aligned:
                item["names"][names[pos].strip()] += 1
            item["qs"][r["Interaction ID"]] = q
    content = []
    for u, item in by_url.items():
        qs = list(item["qs"].values())
        if item["names"]:
            name = item["names"].most_common(1)[0][0]
        else:
            name = unquote(parse_qs(urlparse(u).query).get("file", ["Title missing in export"])[0])
        if is_kb(u):
            source = "ServiceNow KB"
        else:
            parts = urlparse(u).path.split("/")
            source = "SharePoint: " + unquote(parts[2]) if len(parts) > 2 else "SharePoint"
        good = [q for q in qs if q["outcome"] != "Weak answer"]
        content.append({
            "url": u, "name": name, "source": source, "questions": len(qs),
            "weak": len(qs) - len(good), "escalated": sum(q["escalated"] for q in qs),
            "escalated_pct": pct(sum(q["escalated"] for q in qs), len(qs)),
        })
    content.sort(key=lambda c: -c["questions"])
    content = content[:150]

    with open(os.path.abspath(__file__), encoding="utf-8") as fh:
        code = fh.read()
    meta = [
        {"label": "build_datasets.py", "value": code, "type": "code", "lang": "python"},
        {"label": "Input", "value": "Moveworks Raw Interactions export, %s to %s, %d interactions"
         % (summary["period_start"], summary["period_end"], len(rows))},
    ]
    os.makedirs(out_dir, exist_ok=True)
    for name, data in [("summary", [summary]), ("weekly", weekly), ("domains", domains),
                       ("topics", topics), ("gaps", gaps), ("content", content),
                       ("questions", sorted(typed, key=lambda t: t["time"], reverse=True))]:
        with open(os.path.join(out_dir, name + ".json"), "w", encoding="utf-8") as fh:
            json.dump({"rows": data, "meta": meta}, fh, ensure_ascii=False)
        print(name, len(data), "rows")
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
