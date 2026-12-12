use super::rpc::{Client, Reply};
use serde_json::{json, Value};
use std::collections::HashSet;

const PAGE_SIZE: usize = 8;

fn page_options(limit: usize) -> Value {
    json!({"limit": limit.min(PAGE_SIZE), "sortDirection": "desc", "itemsView": "full"})
}

async fn turn_page(client: &Client, sid: &str, cursor: Option<&str>, limit: usize) -> Reply {
    let mut params = page_options(limit);
    params["threadId"] = json!(sid);
    params["cursor"] = json!(cursor);
    client.call("thread/turns/list", params).await
}

// Start with the newest turns so an arriving turn cannot move the upper bound
// of a restore. The UI and panel messaging both expect chronological order.
async fn collect_turns(client: &Client, sid: &str, mut page: Value, limit: usize) -> Reply {
    let mut turns = Vec::new();
    let mut cursors = HashSet::new();
    loop {
        let data = page
            .get_mut("data")
            .and_then(Value::as_array_mut)
            .ok_or("Codex returned an invalid history page")?;
        turns.extend(data.drain(..).take(limit - turns.len()));
        let Some(cursor) = page["nextCursor"].as_str() else {
            break;
        };
        if turns.len() == limit {
            break;
        }
        if !cursors.insert(cursor.to_owned()) {
            return Err("Codex returned a repeated history cursor".into());
        }
        page = turn_page(client, sid, Some(cursor), limit - turns.len()).await?;
    }
    turns.reverse();
    Ok(Value::Array(turns))
}

pub(super) async fn resume_terminal(client: &Client, mut params: Value) -> Reply {
    let sid = params["threadId"]
        .as_str()
        .ok_or("Missing Codex thread ID")?
        .to_owned();
    params["excludeTurns"] = json!(true);
    // The native renderer restores its own scrollback. Ask only whether a turn
    // exists, so even a single image-heavy turn stays out of the startup IPC.
    params["initialTurnsPage"] = json!({"limit":1,"sortDirection":"desc","itemsView":"notLoaded"});
    let mut resumed = client.call("thread/resume", params).await?;
    if resumed["thread"]["id"] != sid {
        return Err("Codex resumed a different conversation".into());
    }
    let first = resumed
        .as_object_mut()
        .and_then(|r| r.remove("initialTurnsPage"));
    if let Some(mut page) = first.filter(|page| !page.is_null()) {
        let turns = page.get_mut("data").and_then(Value::as_array_mut)
            .ok_or("Codex returned an invalid initial history page")?;
        resumed["historyDeferred"] = json!(!turns.is_empty());
        resumed["thread"]["turns"] = Value::Array(std::mem::take(turns));
    } else if resumed["thread"]["turns"]
        .as_array()
        .is_none_or(Vec::is_empty)
    {
        // Older CLIs can omit the optional page. Leave history available on
        // demand without a second RPC on the terminal's critical path.
        resumed["historyDeferred"] = json!(true);
    }
    Ok(resumed)
}

pub(super) async fn read_thread(client: &Client, sid: &str) -> Reply {
    // The discovery client uses stdio. Legacy rollouts support a single linear
    // read here; repeatedly seeking through legacy history for each page is slow.
    let mut saved = client.call("thread/read", json!({"threadId":sid,"includeTurns":true})).await?;
    if saved["thread"]["id"] != sid {
        return Err("Codex returned a different saved conversation".into());
    }
    if saved["thread"]["historyMode"] == "paginated"
        && saved["thread"]["turns"].as_array().is_none_or(Vec::is_empty) {
        saved["thread"]["turns"] = recent_turns(client, sid, usize::MAX).await?;
    }
    Ok(saved)
}

pub(super) async fn recent_turns(client: &Client, sid: &str, limit: usize) -> Reply {
    if limit == 0 {
        return Ok(json!([]));
    }
    match turn_page(client, sid, None, limit).await {
        Ok(page) => collect_turns(client, sid, page, limit).await,
        Err(e)
            if e.to_ascii_lowercase().contains("method not found")
                || e.contains("unknown variant `thread/turns/list`") =>
        {
            let mut saved = client
                .call("thread/read", json!({"threadId":sid,"includeTurns":true}))
                .await?;
            if saved["thread"]["id"] != sid {
                return Err("Codex returned a different saved conversation".into());
            }
            let Value::Array(mut turns) = saved["thread"]["turns"].take() else {
                return Err("Codex returned an invalid saved conversation".into());
            };
            Ok(Value::Array(
                turns.split_off(turns.len().saturating_sub(limit)),
            ))
        }
        Err(e) => Err(e),
    }
}
