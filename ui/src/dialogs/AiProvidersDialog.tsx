import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Ui } from "../lib/ui";
import { api, errorMessage, type ApiError } from "../lib/api";
import type { Effort, ProviderConfig, ProvidersInfo } from "../lib/api";
import {
  MAX_CONTEXT_TOKENS,
  MAX_REQUESTS_PER_MINUTE,
  PROVIDER_PRESETS,
  presetLabel,
  presetOf,
  providerFromPreset,
  providerProblem,
  providerToSave,
} from "../lib/ai";
import { Dialog } from "../components/Dialog";
import "./dialogs.css";

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** A number field of the Advanced area: empty means "not set". */
const optionalNumber = (text: string): number | null => (text.trim() === "" ? null : Number(text));

/** AI → AI providers: add, edit, test and remove the models the assistant uses. */
function AiProvidersDialog({ ui, close, startPreset }: { ui: Ui; close: () => void; startPreset?: string }) {
  const t = ui.t;
  const [info, setInfo] = useState<ProvidersInfo | null>(null);
  const [edit, setEdit] = useState<ProviderConfig | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [key, setKey] = useState("");
  const [preset, setPreset] = useState(startPreset ?? PROVIDER_PRESETS[0].key);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string; detail?: string } | null>(null);
  const started = useRef(false);

  const add = (key = preset, taken = info?.providers.map((v) => v.config.id) ?? []) => {
    const p = PROVIDER_PRESETS.find((x) => x.key === key) ?? PROVIDER_PRESETS[0];
    setEdit(providerFromPreset(p, taken, presetLabel(p, t)));
    setIsNew(true);
    setKey("");
    setMessage(null);
  };

  useEffect(() => {
    void api.aiProviders().then((i) => {
      setInfo(i);
      // Opened to set up a preset (the panel's "no model yet" buttons).
      if (startPreset && !started.current) {
        started.current = true;
        add(startPreset, i.providers.map((v) => v.config.id));
      }
    });
  }, []);

  const view = edit && info?.providers.find((p) => p.config.id === edit.id);
  const editPreset = edit ? presetOf(edit) : null;
  const models = editPreset?.models ?? [];
  const problem = edit ? providerProblem(edit) : null;
  const set = (patch: Partial<ProviderConfig>) => setEdit((c) => (c ? { ...c, ...patch } : c));

  const save = async (andTest: boolean) => {
    if (!edit || problem) return;
    setBusy(true);
    setMessage(null);
    try {
      const next = await api.aiSaveProvider(providerToSave(edit), key.trim() ? key.trim() : undefined, false);
      setInfo(next);
      setIsNew(false);
      setKey("");
      if (andTest) {
        const model = await api.aiTestProvider(edit.id);
        setMessage({ ok: true, text: t("ai.providers.test_ok", { model }) });
      } else {
        setMessage({ ok: true, text: t("ai.providers.saved") });
      }
    } catch (e) {
      // A provider that asks to wait for hours: its quota is used up.
      if ((e as ApiError)?.kind === "ai_wait_too_long") setMessage({ ok: false, text: t("ai.providers.test_wait_too_long"), detail: errorMessage(e) });
      else setMessage({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!edit) return;
    if (!(await ui.confirm(t("ai.providers.delete_title"), t("ai.providers.delete_confirm", { name: edit.display_name })))) return;
    setInfo(await api.aiDeleteProvider(edit.id));
    setEdit(null);
  };

  const makeDefault = async () => {
    if (!edit) return;
    setInfo(await api.aiSaveProvider(edit, undefined, true));
  };

  const forgetKey = async () => {
    if (!edit) return;
    setInfo(await api.aiSaveProvider(edit, "", false));
  };

  const keySource = view?.key_source ?? "none";

  return (
    <Dialog
      title={t("ai.providers.title")}
      onClose={close}
      className="pv-dialog-wide"
      footer={
        <button className="primary" onClick={close}>
          {t("btn.close")}
        </button>
      }
    >
      <div className="pv-hint">{t("ai.providers.intro")}</div>
      <div className="ai-providers-layout">
        <div className="col">
          <div className="list-box ai-provider-list">
            {info?.providers.map((p) => (
              <div
                key={p.config.id}
                className={`item${edit?.id === p.config.id && !isNew ? " selected" : ""}`}
                onClick={() => {
                  setEdit(p.config);
                  setIsNew(false);
                  setKey("");
                  setMessage(null);
                }}
              >
                <span className="grow ellipsis">
                  {p.config.display_name}
                  <span className="muted small"> · {p.config.model}</span>
                </span>
                {p.is_default && <span className="pv-tag">{t("ai.providers.default")}</span>}
              </div>
            ))}
            {info && info.providers.length === 0 && <div className="item muted">{t("ai.providers.none")}</div>}
          </div>
          <div className="row">
            <select className="grow" value={preset} onChange={(e) => setPreset(e.target.value)} aria-label={t("ai.providers.kind")}>
              {PROVIDER_PRESETS.map((p) => (
                <option key={p.key} value={p.key}>
                  {presetLabel(p, t)}
                </option>
              ))}
            </select>
            <button onClick={() => add()}>{t("ai.providers.add")}</button>
          </div>
        </div>
        {edit ? (
          <div className="form-grid ai-provider-form">
            <label>{t("ai.providers.name")}</label>
            <input type="text" value={edit.display_name} onChange={(e) => set({ display_name: e.target.value })} />
            <label>{t("ai.providers.id")}</label>
            <input type="text" className="mono" value={edit.id} disabled={!isNew} onChange={(e) => set({ id: e.target.value })} />
            <label>{t("ai.providers.model")}</label>
            <>
              <input
                type="text"
                className="mono"
                list="ai-model-suggestions"
                value={edit.model}
                placeholder={t("ai.providers.model_placeholder")}
                onChange={(e) => set({ model: e.target.value })}
              />
              <datalist id="ai-model-suggestions">
                {models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </>
            {edit.kind === "open_ai_compatible" && (
              <>
                <label>{t("ai.providers.base_url")}</label>
                <input type="text" className="mono" value={edit.base_url ?? ""} onChange={(e) => set({ base_url: e.target.value })} />
              </>
            )}
            <label>{t("ai.providers.key")}</label>
            <div className="row">
              <input
                type="password"
                className="grow"
                autoComplete="off"
                value={key}
                disabled={!info?.keychain}
                placeholder={
                  !info?.keychain
                    ? t("ai.providers.no_keychain")
                    : keySource === "keychain"
                      ? t("ai.providers.key_stored")
                      : keySource === "environment"
                        ? t("ai.providers.key_from_env", { name: edit.key_env ?? "" })
                        : editPreset?.free
                          ? t("ai.providers.paste_key")
                          : t("ai.providers.key_placeholder")
                }
                onChange={(e) => setKey(e.target.value)}
              />
              {keySource === "keychain" && (
                <button className="text small-btn" onClick={() => void forgetKey()}>
                  {t("ai.providers.forget_key")}
                </button>
              )}
              {editPreset?.keyUrl && keySource !== "keychain" && (
                <button className="outlined small-btn" onClick={() => void openUrl(editPreset.keyUrl!).catch(() => undefined)}>
                  {t("ai.providers.get_free_key")}
                </button>
              )}
            </div>
            {editPreset?.free && (
              <>
                <span />
                <div className="pv-hint ai-free-notes">
                  <div>{t("ai.providers.gemini_steps")}</div>
                  <div>{t("ai.providers.gemini_no_card")}</div>
                  <div>{t("ai.providers.gemini_privacy")}</div>
                </div>
              </>
            )}
            <label>{t("ai.providers.key_env")}</label>
            <input
              type="text"
              className="mono"
              value={edit.key_env ?? ""}
              placeholder="ANTHROPIC_API_KEY"
              onChange={(e) => set({ key_env: e.target.value || null })}
            />
            {edit.kind === "anthropic" && (
              <>
                <label>{t("ai.providers.effort")}</label>
                <select value={edit.effort} onChange={(e) => set({ effort: e.target.value as Effort })}>
                  {EFFORTS.map((e) => (
                    <option key={e} value={e}>
                      {t(`ai.effort.${e}`)}
                    </option>
                  ))}
                </select>
                <span />
                <label className="row">
                  <input type="checkbox" checked={edit.server_fallback} onChange={(e) => set({ server_fallback: e.target.checked })} />
                  {t("ai.providers.fallback")}
                </label>
              </>
            )}
            <details className="ai-advanced">
              <summary>{t("ai.providers.advanced")}</summary>
              <div className="form-grid">
                <label htmlFor="ai-rpm">{t("ai.providers.rpm")}</label>
                <input
                  id="ai-rpm"
                  type="number"
                  min={1}
                  max={MAX_REQUESTS_PER_MINUTE}
                  step={1}
                  value={edit.requests_per_minute ?? ""}
                  placeholder={t("ai.providers.rpm_placeholder")}
                  onChange={(e) => set({ requests_per_minute: optionalNumber(e.target.value) })}
                />
                <label htmlFor="ai-context">{t("ai.providers.context")}</label>
                <input
                  id="ai-context"
                  type="number"
                  min={1}
                  max={MAX_CONTEXT_TOKENS}
                  step={1}
                  value={edit.context_tokens ?? ""}
                  placeholder={t("ai.providers.context_placeholder")}
                  onChange={(e) => set({ context_tokens: optionalNumber(e.target.value) })}
                />
                <span />
                <div className="pv-hint">{t("ai.providers.advanced_hint")}</div>
              </div>
            </details>
            <span />
            <div className="row">
              <button className="primary" disabled={busy || !!problem} onClick={() => void save(true)}>
                {t("ai.providers.save_test")}
              </button>
              <button disabled={busy || !!problem} onClick={() => void save(false)}>
                {t("btn.save")}
              </button>
              {!isNew && !view?.is_default && (
                <button className="text" disabled={busy} onClick={() => void makeDefault()}>
                  {t("ai.providers.make_default")}
                </button>
              )}
              <span className="spacer" />
              {!isNew && (
                <button className="danger" disabled={busy} onClick={() => void remove()}>
                  {t("btn.delete")}
                </button>
              )}
            </div>
            <span />
            <div className={message ? (message.ok ? "muted" : "error-text") : "pv-hint"}>
              {message ? message.text : problem ? t(problem) : busy ? t("status.loading") : t("ai.providers.privacy")}
              {message?.detail && <div className="muted small">{message.detail}</div>}
            </div>
          </div>
        ) : (
          <div className="pv-hint ai-provider-form">{t("ai.providers.pick")}</div>
        )}
      </div>
    </Dialog>
  );
}

/** AI → AI providers; `startPreset` opens with a new provider of that preset (e.g. the free Gemini key). */
export function openAiProviders(ui: Ui, startPreset?: string): Promise<void> {
  return ui.showDialog<void>((close) => <AiProvidersDialog ui={ui} close={() => close(undefined)} startPreset={startPreset} />, undefined);
}
