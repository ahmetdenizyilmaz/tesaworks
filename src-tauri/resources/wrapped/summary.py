def panel_activity(database, start, until):
    groups = []
    if database.is_file():
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
            groups = db.execute("""
                SELECT panel_id, json_extract(data, '$.target.id'),
                       json_extract(data, '$.actor.provider'), json_extract(data, '$.actor.model'),
                       json_extract(data, '$.target.provider'), json_extract(data, '$.target.model'), count(*)
                  FROM activity_records WHERE kind='handoff' AND started_at>=? AND started_at<?
                   AND json_extract(data, '$.status') IN ('delivered','queued')
                   AND json_extract(data, '$.target.id') IS NOT NULL
                 GROUP BY 1,2,3,4,5,6 ORDER BY 7 DESC,1,2,3,4,5,6
            """, (int(start.timestamp()*1000), int(until.timestamp()*1000))).fetchall()
    volumes = Counter()
    identities = defaultdict(Counter)
    links = Counter()
    for sender, receiver, agent, model, target_agent, target_model, count in groups:
        links[sender, receiver] += count
        for key, provider, name in [(sender, agent, model), (receiver, target_agent, target_model)]:
            volumes[key] += count
            if provider or name:
                identities[key][provider, name] += count
    # Only send anonymous indexes and model metadata across the renderer boundary.
    index = {key: i for i, (key, _) in enumerate(volumes.most_common())}
    actors = []
    for key in index:
        provider, model = max(identities[key], key=identities[key].get, default=(None, None))
        actors.append(dict(agent=provider or "", model=model))
    return dict(total=sum(links.values()), panels=len(volumes), actors=actors,
                nodes=[volumes[key] for key in index],
                edges=[[index[a],index[b],n] for (a,b),n in links.most_common()])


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
    chats = sorted(report.chat_sizes.items(), key=lambda item:(-item[1]['messages'],-item[1]['size'],item[1]['agent']))
    leaders = []
    for key, chat in chats[:12]:
        counts = report.chat_models[key]
        leaders.append(dict(agent=chat['agent'], messages=chat['messages'], model=max(counts, key=counts.get, default=None)))
    try:
        flow = panel_activity(database,start,until)
    except sqlite3.Error:
        report.warnings["Panel history unavailable"] += 1
        flow = None
    return dict(start=start_day.isoformat(), end=end_day.isoformat(), models=models, hours=report.hours,
                days=days, chatCount=len(chats), chats=leaders,
                largest=report.largest_file, longest=report.longest, handoffs=flow,
                replayed=report.replayed_tokens, partial=bool(report.warnings))


if __name__ == '__main__':
    first, last, home, db_file, rate_json = sys.argv[1:]
    result = collect(Path(home) if home else Path.home(), Path(db_file), date.fromisoformat(first), date.fromisoformat(last), json.loads(rate_json))
    print(json.dumps(result, allow_nan=False))
