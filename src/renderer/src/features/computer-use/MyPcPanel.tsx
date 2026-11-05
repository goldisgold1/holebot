// HoleA.I PC Bridge ("My PC"): what this desktop lends agents on the servers the member runs.
// Off by default. Turned on only here, by a person on this PC; the server cannot widen any of it.
import type { MyPcAgentGrant, MyPcState } from "@openbot/contracts/ipc";
import {
  Button,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  SettingsSection,
  Switch,
  SwitchField,
} from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import type { JSX } from "@solidjs/web";
import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";

const REFRESH_MS = 4_000;
const TOGGLE_STYLE = { display: "inline-flex", "align-items": "center", gap: "6px", "margin-left": "12px" };
const ERROR_STYLE = { color: "var(--destructive, #d33)", "font-size": "var(--openbot-text-sm)", margin: "8px 0" };

export function MyPcPanel(): JSX.Element {
  const { t } = useText();
  const [state, setState] = createSignal<MyPcState | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  const run = async (operation: () => Promise<MyPcState>) => {
    try {
      setState(await operation());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  onSettled(() => {
    void run(() => window.openbot.myPc.getState());
    const timer = setInterval(() => void run(() => window.openbot.myPc.getState()), REFRESH_MS);
    onCleanup(() => clearInterval(timer));
  });

  const grant = (key: string): MyPcAgentGrant => state()?.settings.agents[key] ?? { files: false, computer: false };
  const onOff = (value: boolean) => t(value ? "settings.myPc.on" : "settings.myPc.off");
  const setGrant = (key: string, change: Partial<MyPcAgentGrant>) => {
    const current = state();
    if (!current) return;
    void run(() =>
      window.openbot.myPc.update({ agents: { ...current.settings.agents, [key]: { ...grant(key), ...change } } }),
    );
  };
  const addReadFolder = async () => {
    const folder = await window.openbot.myPc.chooseFolder();
    const current = state();
    if (!folder || !current) return;
    void run(() => window.openbot.myPc.update({ readFolders: [...current.settings.readFolders, folder] }));
  };
  const removeReadFolder = (folder: string) => {
    const current = state();
    if (!current) return;
    void run(() =>
      window.openbot.myPc.update({ readFolders: current.settings.readFolders.filter((entry) => entry !== folder) }),
    );
  };
  const chooseDropFolder = async () => {
    const folder = await window.openbot.myPc.chooseFolder();
    if (folder) void run(() => window.openbot.myPc.update({ dropFolder: folder }));
  };
  const serverDescription = (server: MyPcState["servers"][number], enabled: boolean) =>
    server.lastError
      ? t("settings.myPc.server.error", { error: server.lastError })
      : server.polling
        ? t("settings.myPc.server.connected")
        : enabled
          ? t("settings.myPc.server.waiting")
          : t("settings.myPc.server.off");

  return (
    <Show when={state()} fallback={<Show when={error()}>{(text) => <p style={ERROR_STYLE}>{text()}</p>}</Show>}>
      {(current) => (
        <>
          <SettingsSection title={t("settings.myPc.title")} description={t("settings.myPc.description")}>
            <ItemGroup class="settings-modal-card">
              <SwitchField
                checked={current().settings.enabled}
                onChange={(checked) => void run(() => window.openbot.myPc.update({ enabled: checked }))}
                label={t("settings.myPc.enable.title")}
                description={t("settings.myPc.enable.description")}
              />
              <Show when={current().settings.enabled}>
                <Item>
                  <ItemContent>
                    <ItemTitle>
                      {t(
                        current().paused
                          ? "settings.myPc.status.paused"
                          : current().locked
                            ? "settings.myPc.status.locked"
                            : "settings.myPc.status.ready",
                      )}
                    </ItemTitle>
                    <ItemDescription>
                      {t(
                        current().paused
                          ? "settings.myPc.status.pausedDescription"
                          : "settings.myPc.status.readyDescription",
                      )}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button
                      type="button"
                      size="sm"
                      variant={current().paused ? "default" : "destructive"}
                      onClick={() => void run(() => window.openbot.myPc.setPaused(!current().paused))}
                    >
                      {t(current().paused ? "settings.myPc.resume" : "settings.myPc.stop")}
                    </Button>
                  </ItemActions>
                </Item>
              </Show>
            </ItemGroup>
          </SettingsSection>

          <SettingsSection
            title={t("settings.myPc.folders.title")}
            description={t("settings.myPc.folders.description")}
          >
            <ItemGroup class="settings-modal-card">
              <Item>
                <ItemContent>
                  <ItemTitle>{t("settings.myPc.folders.drop")}</ItemTitle>
                  <ItemDescription>{current().settings.dropFolder}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button type="button" size="sm" variant="ghost" onClick={() => void chooseDropFolder()}>
                    {t("settings.myPc.folders.change")}
                  </Button>
                </ItemActions>
              </Item>
              <For each={current().settings.readFolders}>
                {(folder) => (
                  <Item>
                    <ItemContent>
                      <ItemTitle>{t("settings.myPc.folders.readable")}</ItemTitle>
                      <ItemDescription>{folder}</ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <Button type="button" size="sm" variant="ghost" onClick={() => removeReadFolder(folder)}>
                        {t("settings.myPc.folders.remove")}
                      </Button>
                    </ItemActions>
                  </Item>
                )}
              </For>
              <Item>
                <ItemContent>
                  <ItemDescription>{t("settings.myPc.folders.addDescription")}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button type="button" size="sm" variant="ghost" onClick={() => void addReadFolder()}>
                    {t("settings.myPc.folders.add")}
                  </Button>
                </ItemActions>
              </Item>
            </ItemGroup>
          </SettingsSection>

          <For each={current().servers}>
            {(server) => (
              <SettingsSection
                title={t("settings.myPc.server.title", { name: server.name })}
                description={serverDescription(server, current().settings.enabled)}
              >
                <ItemGroup class="settings-modal-card">
                  <For each={server.agents}>
                    {(agent) => {
                      const key = `${server.id}/${agent.id}`;
                      return (
                        <Item>
                          <ItemContent>
                            <ItemTitle>{agent.name}</ItemTitle>
                            <ItemDescription>
                              {t("settings.myPc.agent.summary", {
                                files: onOff(grant(key).files),
                                computer: onOff(grant(key).computer),
                              })}
                            </ItemDescription>
                          </ItemContent>
                          <ItemActions>
                            <span style={TOGGLE_STYLE}>
                              <span>{t("settings.myPc.agent.files")}</span>
                              <Switch
                                checked={grant(key).files}
                                disabled={!current().settings.enabled}
                                onChange={(checked) => setGrant(key, { files: checked })}
                                aria-label={t("settings.myPc.agent.filesLabel", { name: agent.name })}
                              />
                            </span>
                            <span style={TOGGLE_STYLE}>
                              <span>{t("settings.myPc.agent.screen")}</span>
                              <Switch
                                checked={grant(key).computer}
                                disabled={!current().settings.enabled || !current().computerAvailable}
                                onChange={(checked) => setGrant(key, { computer: checked })}
                                aria-label={t("settings.myPc.agent.screenLabel", { name: agent.name })}
                              />
                            </span>
                          </ItemActions>
                        </Item>
                      );
                    }}
                  </For>
                  <Show when={!current().computerAvailable}>
                    <Item>
                      <ItemContent>
                        <ItemDescription>{t("settings.myPc.screenNeedsSetup")}</ItemDescription>
                      </ItemContent>
                    </Item>
                  </Show>
                </ItemGroup>
              </SettingsSection>
            )}
          </For>

          <SettingsSection
            title={t("settings.myPc.activity.title")}
            description={t("settings.myPc.activity.description")}
            actions={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => void window.openbot.myPc.openActivityLog()}
              >
                {t("settings.myPc.activity.open")}
              </Button>
            }
          >
            <ItemGroup class="settings-modal-card">
              <Show
                when={current().activity.length > 0}
                fallback={
                  <Item>
                    <ItemContent>
                      <ItemDescription>{t("settings.myPc.activity.empty")}</ItemDescription>
                    </ItemContent>
                  </Item>
                }
              >
                <For each={current().activity.slice(0, 20)}>
                  {(entry) => (
                    <Item>
                      <ItemContent>
                        <ItemTitle>
                          {t("settings.myPc.activity.entry", {
                            result: entry.ok ? "✓" : "✕",
                            agent: entry.agentName,
                            tool: entry.tool,
                          })}
                        </ItemTitle>
                        <ItemDescription>
                          {t("settings.myPc.activity.detail", {
                            time: new Date(entry.at).toLocaleString(),
                            server: entry.serverName,
                            summary: entry.summary,
                          })}
                        </ItemDescription>
                      </ItemContent>
                    </Item>
                  )}
                </For>
              </Show>
            </ItemGroup>
          </SettingsSection>
          <Show when={error()}>{(text) => <p style={ERROR_STYLE}>{text()}</p>}</Show>
        </>
      )}
    </Show>
  );
}
