def panel_activity(database, start, until):
    links = []
    if database.is_file():
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
            links = db.execute("""
                SELECT panel_id, json_extract(data, '$.target.id'), count(*)
                  FROM activity_records WHERE kind='handoff' AND started_at>=? AND started_at<?
                   AND json_extract(data, '$.status') IN ('delivered','queued')
                   AND json_extract(data, '$.target.id') IS NOT NULL
                 GROUP BY 1,2 ORDER BY 3 DESC,1,2
            """, (int(start.timestamp()*1000), int(until.timestamp()*1000))).fetchall()
    volumes = Counter()
    for sender, receiver, count in links:
        volumes[sender] += count
        volumes[receiver] += count
    index = {key: i for i, (key, _) in enumerate(volumes.most_common(10))}
    return dict(total=sum(n for _,_,n in links), panels=len(volumes),
                nodes=[volumes[key] for key in index],
                edges=[[index[a],index[b],n] for a,b,n in links if a in index and b in index])


def collect(home, database, start_day, end_day, rates):
    start = datetime.combine(start_day, time.min)
    until = datetime.combine(end_day + timedelta(days=1), time.min)
    report = Report(start, min(datetime.now(), until - timedelta(microseconds=1)))
    for reader, root in [(claude, home/'.claude'/'projects'), (codex, home/'.codex')]:
        reader(root, report)
    scan(home/'.gemini'/'antigravity-cli', report, records)
    models = []
    for (agent, model), counts in sorted(report.models.items()):
        models.append(dict(agent=agent, model=model, counts=counts,
                           cost=model_price(report,agent,model,counts,rates)))
    days = Counter()
    for hour, count in report.lifetime.items():
        days[hour[:10]] += count
    chats = sorted(report.chat_sizes.values(), key=lambda c:(-c['messages'],-c['size'],c['agent']))
    try:
        flow = panel_activity(database,start,until)
    except sqlite3.Error:
        report.warnings["Panel history unavailable"] += 1
        flow = None
    return dict(start=start_day.isoformat(), end=end_day.isoformat(), models=models, hours=report.hours,
                days=days, chatCount=len(chats), chats=[dict(agent=c['agent'], messages=c['messages']) for c in chats[:12]],
                largest=report.largest_file, longest=report.longest, handoffs=flow,
                replayed=report.replayed_tokens, partial=bool(report.warnings))


if __name__ == '__main__':
    first, last, home, db_file, rate_json = sys.argv[1:]
    result = collect(Path(home) if home else Path.home(), Path(db_file), date.fromisoformat(first), date.fromisoformat(last), json.loads(rate_json))
    print(json.dumps(result, allow_nan=False))
