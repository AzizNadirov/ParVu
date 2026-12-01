//! Keeping a conversation sendable: [`repair_history`] makes a stored
//! history safe to send again, and [`fit_history`] trims it to a model's
//! context window. Both work on whole questions ("turns"), so a tool call
//! never loses its result.

use std::collections::HashSet;

use crate::types::{Block, Message, Role};

fn tool_use_ids(m: &Message) -> Vec<&str> {
    m.content
        .iter()
        .filter_map(|b| match b {
            Block::ToolUse { id, .. } => Some(id.as_str()),
            _ => None,
        })
        .collect()
}

fn tool_result_ids(m: &Message) -> Vec<&str> {
    m.content
        .iter()
        .filter_map(|b| match b {
            Block::ToolResult { tool_use_id, .. } => Some(tool_use_id.as_str()),
            _ => None,
        })
        .collect()
}

/// Make a history safe to send again. Providers reject a tool call without
/// its result (and a result without its call): the history is cut at the
/// first such call. An answer cut off mid tool call keeps its text, without
/// the call. It then ends with an answer, never with an unanswered question.
pub fn repair_history(history: &mut Vec<Message>) {
    let mut i = 0;
    let mut cut: Option<(usize, bool)> = None; // (index, strip its tool calls and keep it)
    while i < history.len() {
        let m = &history[i];
        match m.role {
            Role::User => {
                if !tool_result_ids(m).is_empty() {
                    // A result whose call isn't right before it.
                    cut = Some((i, false));
                    break;
                }
                i += 1;
            }
            Role::Assistant => {
                let uses: HashSet<&str> = tool_use_ids(m).into_iter().collect();
                if uses.is_empty() {
                    i += 1;
                    continue;
                }
                let answered = history.get(i + 1).is_some_and(|next| {
                    next.role == Role::User && tool_result_ids(next).into_iter().collect::<HashSet<_>>() == uses
                });
                if !answered {
                    cut = Some((i, true));
                    break;
                }
                i += 2;
            }
        }
    }
    if let Some((at, keep)) = cut {
        history.truncate(if keep { at + 1 } else { at });
        if keep && let Some(last) = history.last_mut() {
            last.content.retain(|b| !matches!(b, Block::ToolUse { .. }));
            if !last.content.iter().any(|b| matches!(b, Block::Text { text } if !text.trim().is_empty())) {
                history.pop();
            }
        }
    }
    while history.last().is_some_and(|m| m.role == Role::User) {
        history.pop();
    }
}

/// Where each question starts in the history: a user message with text (a
/// message of tool results continues the turn before it).
pub fn turn_starts(h: &[Message]) -> Vec<usize> {
    h.iter()
        .enumerate()
        .filter(|(_, m)| m.role == Role::User && m.content.iter().any(|b| matches!(b, Block::Text { .. })))
        .map(|(i, _)| i)
        .collect()
}


/// Rough token count of `chars` characters of JSON and table data: about
/// three characters per token, which errs on the large side.
pub fn estimate_tokens(chars: usize) -> u64 {
    (chars as u64).div_ceil(3)
}

/// What replaces a tool result dropped to fit the context window.
pub const OMITTED_RESULT: &str = "[result omitted to fit the model's context window; run the tool again if you need it]";

fn message_chars(m: &Message) -> usize {
    serde_json::to_string(m).map(|s| s.len()).unwrap_or(0)
}

/// Trim `history` so that a request with `fixed_chars` of system prompt and
/// tool definitions fits in `max_tokens` (estimated). The oldest questions
/// go first, whole; the latest question is always kept. If it alone is
/// still too big, its older tool results (all but the last message's) are
/// replaced by [`OMITTED_RESULT`], oldest first, keeping every call paired
/// with its result. Returns whether anything was trimmed.
pub fn fit_history(history: &mut Vec<Message>, fixed_chars: usize, max_tokens: u64) -> bool {
    let total = |h: &[Message]| fixed_chars + h.iter().map(message_chars).sum::<usize>();
    let fits = |h: &[Message]| estimate_tokens(total(h)) <= max_tokens;
    let mut trimmed = false;
    while !fits(history) {
        match turn_starts(history).get(1) {
            Some(&next) => {
                history.drain(..next);
                trimmed = true;
            }
            None => break,
        }
    }
    if fits(history) || history.len() < 2 {
        return trimmed;
    }
    let last = history.len() - 1;
    for i in 0..last {
        for b in history[i].content.iter_mut() {
            if let Block::ToolResult { content, .. } = b
                && content.len() > OMITTED_RESULT.len()
            {
                *content = OMITTED_RESULT.to_string();
                trimmed = true;
            }
        }
        if fits(history) {
            break;
        }
    }
    trimmed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user(t: &str) -> Message {
        Message::user_text(t)
    }
    fn call(id: &str) -> Message {
        Message {
            role: Role::Assistant,
            content: vec![Block::ToolUse { id: id.into(), name: "query".into(), input: json!({}), invalid: None, extra: None }],
        }
    }
    fn result(id: &str, size: usize) -> Message {
        Message { role: Role::User, content: vec![Block::ToolResult { tool_use_id: id.into(), content: "x".repeat(size), is_error: false }] }
    }
    fn answer(t: &str) -> Message {
        Message { role: Role::Assistant, content: vec![Block::Text { text: t.into() }] }
    }
    fn chars(h: &[Message]) -> usize {
        h.iter().map(message_chars).sum()
    }
    /// Every tool call is followed by exactly its result.
    fn paired(h: &[Message]) -> bool {
        let mut copy = h.to_vec();
        copy.push(answer("end"));
        repair_history(&mut copy);
        copy.len() == h.len() + 1
    }

    #[test]
    fn oldest_whole_questions_go_first() {
        let mut h = vec![
            user("q1"), call("a"), result("a", 3000), answer("a1"),
            user("q2"), call("b"), result("b", 3000), answer("a2"),
            user("q3"), call("c"), result("c", 100),
        ];
        let all = chars(&h);
        assert!(!fit_history(&mut h, 0, estimate_tokens(all)), "fits: unchanged");
        assert_eq!(h.len(), 11);
        // Room for a bit more than the last two questions.
        let budget = estimate_tokens(chars(&h[4..]) + 10);
        assert!(fit_history(&mut h, 0, budget));
        assert_eq!(h[0], user("q2"), "q1 dropped whole");
        assert!(paired(&h));
        // The system prompt and tools count too.
        assert!(fit_history(&mut h, 3000, budget));
        assert_eq!(h[0], user("q3"));
        assert!(paired(&h));
    }

    #[test]
    fn the_latest_question_loses_older_results_not_pairs() {
        let mut h = vec![user("q"), call("a"), result("a", 9000), call("b"), result("b", 9000), call("c"), result("c", 500)];
        assert!(fit_history(&mut h, 0, estimate_tokens(4000)));
        assert_eq!(h.len(), 7, "nothing removed, only shortened");
        assert!(paired(&h));
        let Block::ToolResult { content, .. } = &h[2].content[0] else { panic!() };
        assert_eq!(content, OMITTED_RESULT);
        let Block::ToolResult { content, .. } = &h[6].content[0] else { panic!() };
        assert_eq!(content.len(), 500, "the newest result stays");
    }
}
