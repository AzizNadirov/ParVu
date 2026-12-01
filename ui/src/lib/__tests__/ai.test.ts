import { describe, expect, it } from "vitest";
import {
  FREE_PRESET,
  GEMINI_BASE_URL,
  PROVIDER_PRESETS,
  applyEvent,
  errorText,
  parseOptionalCount,
  presetLabel,
  presetOf,
  providerToSave,
  waitDuration,
  waitText,
  chatToSave,
  emptyChat,
  finishRun,
  looksLikeKey,
  providerFromPreset,
  providerProblem,
  restoreChat,
  restoredDivider,
  startRun,
  toolCallLabel,
  usageLabel,
} from "../ai";

describe("AI assistant logic", () => {
  it("builds a transcript from streamed events", () => {
    let s = startRun(emptyChat(), "North total?", 7);
    s = applyEvent(s, { type: "delta", delta: { type: "thinking", text: "Sum " } });
    s = applyEvent(s, { type: "delta", delta: { type: "thinking", text: "qty." } });
    s = applyEvent(s, { type: "delta", delta: { type: "tool_start", id: "t1", name: "query" } });
    s = applyEvent(s, { type: "tool_call", id: "t1", name: "query", input: { sql: "SELECT 1" } });
    s = applyEvent(s, { type: "tool_result", id: "t1", preview: "[[15]]", is_error: false });
    s = applyEvent(s, { type: "delta", delta: { type: "text", text: "North sold " } });
    s = applyEvent(s, { type: "delta", delta: { type: "text", text: "15." } });
    s = applyEvent(s, { type: "usage", usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0 }, model: "m", cost_usd: 0.008 });
    s = applyEvent(s, { type: "done", stop: { type: "end_turn" } });
    s = finishRun(s, null, false);

    expect(s.runId).toBeNull();
    const a = s.items[1];
    expect(a.kind).toBe("assistant");
    if (a.kind !== "assistant") return;
    expect(a.done).toBe(true);
    expect(a.parts).toEqual([
      { type: "thinking", text: "Sum qty." },
      { type: "tool", id: "t1", name: "query", input: { sql: "SELECT 1" }, result: "[[15]]", isError: false },
      { type: "text", text: "North sold 15." },
    ]);
    expect(usageLabel(s)).toBe("1.2k tokens · $0.0080");
    // A model without a price makes the total unknown.
    s = applyEvent(s, { type: "usage", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }, model: "x", cost_usd: null });
    expect(usageLabel(s)).toBe("1.2k tokens");
  });

  it("keeps errors and cancellations on the reply", () => {
    let s = finishRun(startRun(emptyChat(), "q", 1), "anthropic error (401): bad key", false);
    const a = s.items[1];
    expect(a.kind === "assistant" && a.error).toBe("anthropic error (401): bad key");
    s = finishRun(startRun(s, "q2", 2), null, true);
    const b = s.items[3];
    expect(b.kind === "assistant" && b.cancelled).toBe(true);
  });

  it("provider presets and checks", () => {
    const anthropic = providerFromPreset(PROVIDER_PRESETS.find((p) => p.key === "anthropic")!, ["anthropic"]);
    expect(anthropic).toMatchObject({ id: "anthropic-2", kind: "anthropic", model: "claude-opus-5-5", server_fallback: true });
    expect(providerProblem(anthropic)).toBeNull();
    const ollama = providerFromPreset(PROVIDER_PRESETS.find((p) => p.key === "ollama")!, []);
    expect(ollama.base_url).toBe("http://localhost:11434/v1");
    expect(providerProblem(ollama)).toBe("ai.providers.need_model");
    expect(providerProblem({ ...ollama, model: "llama3.1", base_url: "" })).toBe("ai.providers.need_url");
    expect(providerProblem({ ...anthropic, id: "bad id" })).toBe("ai.providers.bad_id");
  });

  it("the free Gemini preset comes first and fills in everything but the key", () => {
    const p = PROVIDER_PRESETS[0];
    expect(p.key).toBe(FREE_PRESET);
    expect(p).toMatchObject({ free: true, needsKey: true, keyUrl: "https://aistudio.google.com/app/apikey" });
    const t = (k: string) => `T:${k}`;
    expect(presetLabel(p, t)).toBe("T:ai.preset.gemini_free");
    expect(presetLabel(PROVIDER_PRESETS.find((x) => x.key === "openai")!, t)).toBe("OpenAI");
    const c = providerFromPreset(p, [], presetLabel(p, t));
    expect(c).toMatchObject({
      id: "gemini-free",
      kind: "open_ai_compatible",
      base_url: GEMINI_BASE_URL,
      model: "gemini-3.5-flash-lite",
      key_env: "GEMINI_API_KEY",
      display_name: "T:ai.preset.gemini_free",
    });
    expect(c.requests_per_minute ?? null).toBeNull();
    expect(providerProblem(c)).toBeNull();
    // Any Gemini provider gets the free-key help.
    expect(presetOf({ ...c, id: "g", model: "gemini-3.5-pro" })?.key).toBe(FREE_PRESET);
    expect(presetOf({ ...c, base_url: "http://localhost:11434/v1" })?.key).toBe("ollama");
  });

  it("advanced fields: checked, and left out of the file when empty", () => {
    expect(parseOptionalCount("", 10)).toBeNull();
    expect(parseOptionalCount(" 2 ", 10)).toBe(2);
    expect(parseOptionalCount("0", 10)).toBeUndefined();
    expect(parseOptionalCount("2.5", 10)).toBeUndefined();
    expect(parseOptionalCount("11", 10)).toBeUndefined();
    const c = providerFromPreset(PROVIDER_PRESETS[0], []);
    expect(providerProblem({ ...c, requests_per_minute: 15, context_tokens: 1_000_000 })).toBeNull();
    expect(providerProblem({ ...c, requests_per_minute: 0 })).toBe("ai.providers.bad_rpm");
    expect(providerProblem({ ...c, requests_per_minute: Number.NaN })).toBe("ai.providers.bad_rpm");
    expect(providerProblem({ ...c, context_tokens: 1.5 })).toBe("ai.providers.bad_context");
    const saved = providerToSave({ ...c, requests_per_minute: null, context_tokens: null });
    expect("requests_per_minute" in saved || "context_tokens" in saved).toBe(false);
    expect(providerToSave({ ...c, requests_per_minute: 10 }).requests_per_minute).toBe(10);
  });

  it("waits count down and end with the next event", () => {
    let s = startRun(emptyChat(), "q", 3);
    s = applyEvent(s, { type: "wait", seconds: 23, reason: { type: "pace" } }, 1_000_000);
    expect(waitText(s.wait, 1_000_000)).toEqual({ key: "ai.wait.pace", args: { seconds: 23 } });
    expect(waitText(s.wait, 1_000_000 + 10_400)).toEqual({ key: "ai.wait.pace", args: { seconds: 13 } });
    expect(waitText(s.wait, 1_000_000 + 23_000)).toBeNull();
    s = applyEvent(s, { type: "wait", seconds: 30, reason: { type: "rate_limited", attempt: 2, of: 3 } }, 0);
    expect(waitText(s.wait, 0)).toEqual({ key: "ai.wait.rate_limited", args: { seconds: 30, attempt: 2, of: 3 } });
    s = applyEvent(s, { type: "delta", delta: { type: "text", text: "Hi" } });
    expect(s.wait).toBeUndefined();
    s = applyEvent(s, { type: "wait", seconds: 5, reason: { type: "pace" } });
    s = finishRun(s, null, true);
    expect(s.wait).toBeUndefined();
    s = applyEvent(startRun(s, "q2", 4), { type: "trimmed" });
    expect(s.items[s.items.length - 1]).toMatchObject({ kind: "assistant", trimmed: true });
  });

  it("rate-limit errors are explained in the user's language, with the details kept", () => {
    const t = (k: string, a?: Record<string, string | number>) => (a ? `${k}${JSON.stringify(a)}` : k);
    expect(waitDuration(90)).toEqual({ key: "ai.duration.minutes", args: { count: 2 } });
    expect(waitDuration(5 * 3600)).toEqual({ key: "ai.duration.hours", args: { count: 5 } });
    expect(waitDuration(2_657_639)).toEqual({ key: "ai.duration.days", args: { count: 31 } });
    expect(errorText({ type: "wait_too_long", provider: "Gemini", seconds: 7200 }, t)).toBe(
      'ai.error.wait_too_long{"provider":"Gemini","wait":"ai.duration.hours{\\"count\\":2}"}',
    );
    expect(errorText({ type: "rate_limited", provider: "Groq" }, t)).toBe('ai.error.rate_limited{"provider":"Groq"}');
    const code = { type: "wait_too_long" as const, provider: "Gemini", seconds: 7200 };
    const s = finishRun(startRun(emptyChat(), "q", 1), "Gemini asks to wait 7200 s", false, code);
    const item = s.items[1];
    expect(item).toMatchObject({ kind: "assistant", errorCode: code, error: "Gemini asks to wait 7200 s" });
    // Saved with the file and restored.
    const back = restoreChat(chatToSave(s), 1);
    expect(back?.items[1]).toMatchObject({ errorCode: code });
  });

  it("labels and key detection", () => {
    expect(toolCallLabel("query", { sql: "SELECT 1" })).toBe('query(sql: "SELECT 1")');
    expect(looksLikeKey("my key sk-ant-api03-abcdef123456")).toBe(true);
    expect(looksLikeKey("SELECT * FROM sk")).toBe(false);
  });
});

import {
  answerText,
  isSqlBlock,
  markdownSegments,
  quoteIdent,
  sqlEditBlocker,
  sqlIdentifiers,
  tableToTsv,
  toolResultCopyText,
  toolResultSql,
  toolResultTable,
} from "../ai";
import { sqlSpans } from "../sqlHighlight";

describe("AI results and SQL actions", () => {
  const rows = JSON.stringify({
    columns: ["region", "note"],
    types: ["VARCHAR", "VARCHAR"],
    rows: [["north", "a\tb"], ["south", null]],
    truncated: true,
  });

  it("reads tool results as tables", () => {
    expect(toolResultTable("query", rows)).toEqual({
      columns: ["region", "note"],
      rows: [["north", "a\tb"], ["south", null]],
      truncated: true,
    });
    const described = JSON.stringify({ table: "sales", rows: 6, columns: [{ name: "id", type: "INTEGER" }], steps: [] });
    expect(toolResultTable("describe_table", described)?.rows).toEqual([["id", "INTEGER"]]);
    const stats = JSON.stringify({ column: "qty", row_count: 6, mean: 4.25, min: null });
    expect(toolResultTable("column_stats", stats)?.rows).toEqual([["column", "qty"], ["row_count", "6"], ["mean", "4.25"], ["min", null]]);
    // Cut short for the model, an error, or not JSON: no table.
    expect(toolResultTable("query", rows.slice(0, 30) + " …[truncated]")).toBeNull();
    expect(toolResultTable("query", "Unknown table \"x\".")).toBeNull();
    expect(toolResultTable("query", undefined)).toBeNull();
  });

  it("copies results as TSV, or the text as it is", () => {
    const t = toolResultTable("query", rows)!;
    expect(tableToTsv(t)).toBe("region\tnote\nnorth\ta b\nsouth\t");
    expect(toolResultCopyText("query", rows)).toBe("region\tnote\nnorth\ta b\nsouth\t");
    expect(toolResultCopyText("undo", "Undone.")).toBe("Undone.");
  });

  it("builds SQL for results that can open in a new tab", () => {
    expect(toolResultSql("query", { sql: " SELECT 1 ", max_rows: 10 })).toBe("SELECT 1");
    expect(toolResultSql("query", { sql: "" })).toBeNull();
    expect(toolResultSql("value_counts", { table: 'my "t"', column: "Region", k: 5 })).toBe(
      'SELECT "Region" AS value, COUNT(*) AS count FROM "my ""t""" GROUP BY ALL ORDER BY count DESC, value',
    );
    expect(toolResultSql("sample_rows", { table: "sales", n: 5 })).toBe('SELECT * FROM "sales" LIMIT 5');
    expect(toolResultSql("sample_rows", { table: "sales", mode: "random", n: 500 })).toContain("reservoir(100 ROWS)");
    expect(toolResultSql("describe_table", { table: "sales" })).toBeNull();
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });

  it("finds SQL code blocks", () => {
    expect(isSqlBlock("sql", "anything")).toBe(true);
    expect(isSqlBlock("DuckDB", "x")).toBe(true);
    expect(isSqlBlock("python", "select = 1")).toBe(false);
    expect(isSqlBlock("", "  WITH t AS (SELECT 1) SELECT * FROM t")).toBe(true);
    expect(isSqlBlock("", "FROM sales SELECT region")).toBe(true);
    expect(isSqlBlock(undefined, "region | total")).toBe(false);
    const segs = markdownSegments("Total by region:\n\n```sql\nSELECT region FROM sales\n```\n\nAnd:\n\n```python\nprint(1)\n```\n");
    expect(segs.map((s) => s.kind)).toEqual(["md", "code", "md", "code"]);
    expect(segs[1]).toEqual({ kind: "code", lang: "sql", text: "SELECT region FROM sales", sql: true });
    expect(segs[3]).toMatchObject({ kind: "code", lang: "python", sql: false });
    expect(segs[0]).toMatchObject({ kind: "md" });
    expect((segs[0] as { source: string }).source).toContain("Total by region:");
    // Raw HTML stays in the prose segment, for the safe renderer.
    expect(markdownSegments("<img src=x onerror=alert(1)>")).toEqual([{ kind: "md", source: "<img src=x onerror=alert(1)>" }]);
  });

  it("lets SQL into the editor only when its tables have no steps", () => {
    const tabs = [
      { name: "sales", steps: [{ key: "step.filter" }] },
      { name: "Regions", steps: [] },
    ];
    expect(sqlIdentifiers(`SELECT "Sales"."a b", x FROM t -- sales\nWHERE y = 'sales' /* sales */`)).toEqual([
      "select",
      "sales",
      "a b",
      "x",
      "from",
      "t",
      "where",
      "y",
    ]);
    expect(sqlEditBlocker("SELECT * FROM regions", tabs)).toBeNull();
    expect(sqlEditBlocker("SELECT * FROM SALES s JOIN regions USING (region)", tabs)).toBe("sales");
    expect(sqlEditBlocker('SELECT * FROM "sales"', tabs)).toBe("sales");
    expect(sqlEditBlocker("SELECT 'sales' AS name FROM regions", tabs)).toBeNull();
    expect(sqlEditBlocker("SELECT 1", [])).toBeNull();
  });

  it("copies an answer's text", () => {
    expect(
      answerText([
        { type: "thinking", text: "hmm" },
        { type: "text", text: "First.\n" },
        { type: "tool", id: "1", name: "query" },
        { type: "text", text: "```sql\nSELECT 1\n```" },
      ]),
    ).toBe("First.\n\n```sql\nSELECT 1\n```");
  });

  it("splits SQL into highlighted spans without losing text", () => {
    const sql = "SELECT region, 'x' AS s FROM sales -- note\nWHERE qty > 3";
    const spans = sqlSpans(sql);
    expect(spans.map((s) => s.text).join("")).toBe(sql);
    expect(spans.find((s) => s.text === "SELECT")?.cls).toContain("tok-keyword");
    expect(spans.find((s) => s.text === "'x'")?.cls).toContain("tok-string");
  });
});

describe("saved conversations", () => {
  const finished = () => {
    let s = startRun(emptyChat(), "How many rows?", 3);
    s = applyEvent(s, { type: "tool_call", id: "t1", name: "query", input: { sql: "SELECT COUNT(*) FROM sales" } });
    s = applyEvent(s, { type: "tool_result", id: "t1", preview: '{"columns":["n"],"rows":[[5]]}', is_error: false });
    s = applyEvent(s, { type: "delta", delta: { type: "text", text: "There are 5." } });
    s = applyEvent(s, { type: "usage", usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 1, cache_write_tokens: 0 }, model: "m", cost_usd: 0.25 });
    s = applyEvent(s, { type: "done", stop: { type: "end_turn" } });
    s = finishRun(s, null, false);
    s = startRun(s, "And by region?", 4);
    return finishRun(s, "Network error", false);
  };

  it("restores the transcript as it was saved (through JSON)", () => {
    const s = finished();
    const saved = JSON.parse(JSON.stringify(chatToSave(s)));
    const back = restoreChat(saved, 1_700_000_000_000)!;
    expect(back.items).toEqual(s.items);
    expect(back.usage).toEqual(s.usage);
    expect(back.cost).toBe(0.25);
    expect(back.runId).toBeNull();
    expect(back.restored).toEqual({ count: 4, updatedMs: 1_700_000_000_000 });
    // Restored tool calls keep what the actions need: name, input, result.
    const a = back.items[1];
    expect(a.kind === "assistant" && a.parts[0]).toEqual({
      type: "tool",
      id: "t1",
      name: "query",
      input: { sql: "SELECT COUNT(*) FROM sales" },
      result: '{"columns":["n"],"rows":[[5]]}',
      isError: false,
    });
    const err = back.items[3];
    expect(err.kind === "assistant" && err.error).toBe("Network error");
  });

  it("saves only finished replies", () => {
    const s = startRun(finished(), "Still running", 9);
    const saved = chatToSave(s);
    expect(saved.items).toHaveLength(5);
    expect((saved.items[4] as { kind: string }).kind).toBe("user");
  });

  it("skips anything malformed instead of trusting the file", () => {
    expect(restoreChat(null, 0)).toBeNull();
    expect(restoreChat({ items: "no" }, 0)).toBeNull();
    expect(restoreChat({ items: [] }, 0)).toBeNull();
    expect(restoreChat({ items: [{ kind: "robot" }, 5, { kind: "user", text: 7 }] }, 0)).toBeNull();
    const back = restoreChat(
      {
        items: [
          { kind: "user", text: "q" },
          { kind: "assistant", done: false, parts: [{ type: "text", text: "half" }, { type: "tool" }, { type: "weird" }] },
        ],
        usage: "x",
        cost: "y",
      },
      5,
    )!;
    expect(back.items[1]).toEqual({ kind: "assistant", parts: [{ type: "text", text: "half" }], done: true, cancelled: true });
    expect(back.usage).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });
    expect(back.cost).toBe(0);
    expect(restoreChat({ items: [{ kind: "user", text: "q" }], cost: null }, 0)!.cost).toBeNull();
  });

  it("marks where the earlier conversation ends", () => {
    expect(restoredDivider(finished())).toBeNull();
    const back = restoreChat(chatToSave(finished()), 42)!;
    expect(restoredDivider(back)).toEqual({ updatedMs: 42, after: null });
    const more = finishRun(startRun(back, "Next?", 11), null, false);
    expect(restoredDivider(more)).toEqual({ updatedMs: 42, after: 4 });
    // The new chat after "New conversation" has no divider.
    expect(restoredDivider(emptyChat())).toBeNull();
  });
});
