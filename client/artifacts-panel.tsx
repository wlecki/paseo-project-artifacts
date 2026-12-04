import {
  type AgentRef,
  type PluginComposer,
  type PluginWorkspacePanelProps,
  useAgent,
  useAgents,
  useComposers,
  useRpc,
  useSubscription,
  useTabState,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";
import { z } from "zod";
import {
  type ArtifactRecord,
  deleteArtifactRpc,
  listArtifactsRpc,
  openArtifactRpc,
  outputInstructions,
  previewArtifactRpc,
  watchArtifactsSubscription,
} from "../shared/artifacts";
import { blockSeparator, chatTextRpc, fullTextBlock, referenceLine } from "../shared/chat";
import { formatSize, formatWhen, kindIcon } from "./format";

type Theme = PluginWorkspacePanelProps["theme"];

const tabStateSchema = z.object({ selectedId: z.string().nullable() });

function useStyles(theme: Theme, compact: boolean) {
  return useMemo(() => {
    const pad = compact ? 12 : 16;
    return {
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: pad,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      headerTitle: { flex: 1, color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      iconButton: { padding: 6, borderRadius: 6 },
      list: { paddingVertical: 4 },
      row: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 10,
        paddingHorizontal: pad,
        paddingVertical: 10,
      },
      rowPressed: { backgroundColor: theme.colors.surface1 },
      rowBody: { flex: 1, gap: 2 },
      rowTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "500" as const },
      meta: { color: theme.colors.foregroundMuted, fontSize: 12 },
      empty: { padding: pad, gap: 10 },
      emptyTitle: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      body: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 },
      error: { color: theme.colors.statusDanger, fontSize: 13, padding: pad },
      detail: { padding: pad, gap: 12 },
      detailTitle: { color: theme.colors.foreground, fontSize: 16, fontWeight: "600" as const },
      actions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      button: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      buttonDanger: { borderColor: theme.colors.statusDanger },
      buttonText: { color: theme.colors.foreground, fontSize: 12 },
      buttonDangerText: { color: theme.colors.statusDanger, fontSize: 12 },
      primaryButton: {
        alignSelf: "flex-start" as const,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      primaryButtonText: { color: theme.colors.accentForeground, fontSize: 13 },
      previewBox: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: pad,
        backgroundColor: theme.colors.surface1,
      },
      chatBox: {
        gap: 8,
        padding: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
      },
      chatRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      code: {
        color: theme.colors.foreground,
        fontFamily: "monospace",
        fontSize: 12,
        lineHeight: 18,
      },
    };
  }, [theme, compact]);
}

type Styles = ReturnType<typeof useStyles>;

function ActionButton({
  styles,
  theme,
  icon,
  label,
  danger,
  onPress,
}: {
  styles: Styles;
  theme: Theme;
  icon: string;
  label: string;
  danger?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={[styles.button, danger ? styles.buttonDanger : null]}
    >
      <Icon name={icon} size={14} color={danger ? theme.colors.statusDanger : theme.colors.foreground} />
      <Text style={danger ? styles.buttonDangerText : styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

/**
 * Appends text to the end of a composer's prompt as its own block and puts the cursor after it.
 * Appending (not insertText) never splits a sentence at the cursor or replaces a selection.
 */
function addToComposer(composer: PluginComposer, text: string): void {
  const before = composer.prompt;
  const next = before + blockSeparator(before) + text;
  composer.setPrompt(next);
  // A rejected focus (the chat is gone or off screen) is fine to ignore.
  composer.focus({ selection: { start: next.length, end: next.length } }).catch(() => undefined);
}

function agentLabel(agent: { title: string | null; provider: string } | null): string {
  return agent?.title || (agent ? `${agent.provider} agent` : "agent");
}

/**
 * One chat of the workspace. Registers its composer so the focused one can be named, and shows a
 * button while the user picks a chat. Renders nothing for an archived agent (no composer).
 */
function AgentTarget({
  agentRef,
  showButton,
  styles,
  theme,
  names,
  onPick,
}: {
  agentRef: AgentRef;
  showButton: boolean;
  styles: Styles;
  theme: Theme;
  names: Map<PluginComposer, string>;
  onPick: (composer: PluginComposer, title: string) => void;
}) {
  const agent = useAgent(agentRef);
  const [composer] = useComposers({ agentId: agentRef.id });
  const title = agentLabel(agent);
  useEffect(() => {
    if (!composer) return;
    names.set(composer, title);
    return () => {
      names.delete(composer);
    };
  }, [composer, title, names]);
  if (!showButton || !composer) return null;
  return (
    <ActionButton
      styles={styles}
      theme={theme}
      icon="MessageSquare"
      label={title}
      onPress={() => onPick(composer, title)}
    />
  );
}

function ImagePreview({ uri, styles }: { uri: string; styles: Styles }) {
  const [aspectRatio, setAspectRatio] = useState(4 / 3);
  return (
    <View style={styles.previewBox}>
      <Image
        source={{ uri }}
        resizeMode="contain"
        accessibilityIgnoresInvertColors
        onLoad={(event) => {
          const source = event.nativeEvent?.source;
          if (source && source.width > 0 && source.height > 0) {
            setAspectRatio(source.width / source.height);
          }
        }}
        style={{ width: "100%", aspectRatio }}
      />
    </View>
  );
}

function ArtifactDetail({
  workspaceId,
  record,
  styles,
  theme,
  onBack,
}: {
  workspaceId: string;
  record: ArtifactRecord;
  styles: Styles;
  theme: Theme;
  onBack: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const preview = useRpc(previewArtifactRpc);
  const open = useRpc(openArtifactRpc);
  const remove = useRpc(deleteArtifactRpc);
  const chatText = useRpc(chatTextRpc);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  /** Text waiting for the user to pick a chat, when no chat is focused. */
  const [pending, setPending] = useState<string | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  // State updates are async, so a fast double tap needs a ref to see the first tap.
  const chatBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const recordIdRef = useRef(record.id);
  recordIdRef.current = record.id;
  const [focused] = useComposers({ focused: true });
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const composerNames = useRef(new Map<PluginComposer, string>()).current;
  const agentRefs = useAgents({
    where: (agent) => agent.workspaceId === workspaceId && !agent.background && agent.status !== "closed",
    orderBy: ["lastActivityAt", "desc"],
  });
  const isText = record.kind === "markdown" || record.kind === "text";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!confirmDelete) return;
    const timer = setTimeout(() => setConfirmDelete(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmDelete]);

  const previewQuery = useQuery({
    queryKey: ["artifact-preview", workspaceId, record.id, record.updatedAt],
    queryFn: () => preview({ workspaceId, id: record.id }),
    enabled: record.kind !== "binary",
    staleTime: Infinity,
  });

  const openMutation = useMutation({
    mutationFn: (action: "open" | "reveal") => open({ workspaceId, id: record.id, action }),
    onError: (error) => toast.error(error instanceof Error ? error.message : "Could not open the file."),
  });

  const deleteMutation = useMutation({
    mutationFn: () => remove({ workspaceId, id: record.id }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["artifacts", workspaceId] });
      toast.show("Artifact deleted", { variant: "success" });
      onBack();
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Could not delete."),
  });

  const data = previewQuery.data;
  const by = record.agentTitle ?? record.provider ?? "unknown agent";
  const where = record.workspaceName ? ` · ${record.workspaceName}` : "";

  async function copyFallback(text: string, message: string) {
    try {
      await copyText(text);
      toast.show(message, { variant: "success" });
    } catch {
      toast.error("Could not copy the text.");
    }
  }

  async function addToChat(mode: "reference" | "full") {
    if (chatBusyRef.current) return;
    chatBusyRef.current = true;
    setChatBusy(true);
    const id = record.id;
    let text: string;
    try {
      const result = await chatText({ workspaceId, id: record.id, withText: mode === "full" });
      text =
        mode === "full" && result.text !== null
          ? `${fullTextBlock(record, result.path, result.text, result.truncated)}\n\n`
          : referenceLine(record, result.path);
    } catch (error) {
      if (mountedRef.current) toast.error(error instanceof Error ? error.message : "Could not read the artifact.");
      return;
    } finally {
      chatBusyRef.current = false;
      if (mountedRef.current) setChatBusy(false);
    }
    // The user left this artifact while the text loaded: don't add it anywhere.
    if (!mountedRef.current || recordIdRef.current !== id) return;
    // Read the latest state: the focused chat may have changed during the request.
    const target = focusedRef.current;
    if (target) {
      addToComposer(target, text);
      const name = composerNames.get(target);
      toast.show(name ? `Added to ${name}` : "Added to chat", { variant: "success" });
      setChatOpen(false);
      return;
    }
    // Count only chats that have a composer: archived agents have none.
    if (composerNames.size === 0) {
      setChatOpen(false);
      await copyFallback(text, "Copied. There is no chat in this workspace to add it to.");
      return;
    }
    setPending(text);
  }

  const targets = agentRefs.map((agentRef) => (
    <AgentTarget
      key={agentRef.key}
      agentRef={agentRef}
      showButton={pending !== null}
      styles={styles}
      theme={theme}
      names={composerNames}
      onPick={pickChat}
    />
  ));

  function pickChat(composer: PluginComposer, title: string) {
    if (pending === null) return;
    addToComposer(composer, pending);
    toast.show(`Added to ${title}`, { variant: "success" });
    setPending(null);
    setChatOpen(false);
  }

  async function copyBody() {
    if (!data || (data.kind !== "text" && data.kind !== "markdown")) return;
    try {
      await copyText(data.text);
      toast.show("Copied", { variant: "success" });
    } catch {
      toast.error("Could not copy. Select the text and use Copy.");
    }
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to all artifacts"
          onPress={onBack}
          style={styles.iconButton}
        >
          <Icon name="ArrowLeft" size={16} color={theme.colors.foreground} />
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {record.filename}
        </Text>
      </View>
      <ScrollView contentContainerStyle={styles.detail}>
        <Text style={styles.detailTitle} selectable>
          {record.title}
        </Text>
        {record.description ? <Text style={styles.body}>{record.description}</Text> : null}
        <Text style={styles.meta}>
          {formatSize(record.size)} · {by}{where} · {formatWhen(record.updatedAt)}
          {record.origin === "auto" ? " · auto" : ""}
        </Text>
        <View style={styles.actions}>
          <ActionButton
            styles={styles}
            theme={theme}
            icon="ExternalLink"
            label="Open"
            onPress={() => openMutation.mutate("open")}
          />
          <ActionButton
            styles={styles}
            theme={theme}
            icon="FolderOpen"
            label="Show in folder"
            onPress={() => openMutation.mutate("reveal")}
          />
          {data && (data.kind === "text" || data.kind === "markdown") ? (
            <ActionButton styles={styles} theme={theme} icon="Copy" label="Copy" onPress={copyBody} />
          ) : null}
          <ActionButton
            styles={styles}
            theme={theme}
            icon="MessageSquarePlus"
            label="Add to chat"
            onPress={() => {
              setPending(null);
              setChatOpen(!chatOpen);
            }}
          />
          <ActionButton
            styles={styles}
            theme={theme}
            icon="Trash2"
            label={confirmDelete ? "Confirm delete" : "Delete"}
            danger
            onPress={() => {
              if (confirmDelete) deleteMutation.mutate();
              else setConfirmDelete(true);
            }}
          />
        </View>
        {chatOpen ? (
          <View style={styles.chatBox}>
            {pending === null ? (
              <View style={styles.chatRow}>
                <Text style={styles.meta}>{chatBusy ? "Reading…" : "Add to chat as:"}</Text>
                <ActionButton
                  styles={styles}
                  theme={theme}
                  icon="Link"
                  label="Reference"
                  onPress={() => void addToChat("reference")}
                />
                {isText ? (
                  <ActionButton
                    styles={styles}
                    theme={theme}
                    icon="Quote"
                    label="Full text"
                    onPress={() => void addToChat("full")}
                  />
                ) : null}
              </View>
            ) : (
              <Text style={styles.meta}>No chat is focused. Pick one in this workspace:</Text>
            )}
            {/* Mounted while the box is open, so the focused chat can be named in the toast. */}
            {pending === null ? targets : <View style={styles.chatRow}>{targets}</View>}
            {pending !== null ? (
              <View style={styles.chatRow}>
                <ActionButton
                  styles={styles}
                  theme={theme}
                  icon="Copy"
                  label="Copy instead"
                  onPress={() => {
                    const text = pending;
                    setPending(null);
                    setChatOpen(false);
                    void copyFallback(text, "Copied");
                  }}
                />
                <ActionButton
                  styles={styles}
                  theme={theme}
                  icon="X"
                  label="Cancel"
                  onPress={() => {
                    setPending(null);
                    setChatOpen(false);
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
        {record.kind === "binary" ? (
          <Text style={styles.body}>
            No preview for this file type. Use Open to view it in its default app on the daemon machine.
          </Text>
        ) : previewQuery.isPending ? (
          <Text style={styles.meta}>Loading preview…</Text>
        ) : previewQuery.isError ? (
          <Text style={styles.error}>
            {previewQuery.error instanceof Error ? previewQuery.error.message : "Preview failed."}
          </Text>
        ) : data?.kind === "markdown" ? (
          <View style={styles.previewBox}>
            <Markdown>{data.text}</Markdown>
          </View>
        ) : data?.kind === "text" ? (
          <View style={styles.previewBox}>
            <Text style={styles.code} selectable>
              {data.text}
            </Text>
          </View>
        ) : data?.kind === "image" ? (
          <ImagePreview uri={`data:${data.mime};base64,${data.base64}`} styles={styles} />
        ) : data?.kind === "unavailable" ? (
          <Text style={styles.body}>{data.reason}</Text>
        ) : null}
        {data && (data.kind === "text" || data.kind === "markdown") && data.truncated ? (
          <Text style={styles.meta}>Preview shows the first 1 MB. Open the file to see all of it.</Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

export function ArtifactsPanel({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
  const styles = useStyles(theme, layout.compact);
  const toast = useToast();
  const queryClient = useQueryClient();
  const list = useRpc(listArtifactsRpc);
  const [state, setState] = useTabState(tab, tabStateSchema, { selectedId: null });
  const [now, setNow] = useState(() => Date.now());

  const listQuery = useQuery({
    queryKey: ["artifacts", workspaceId],
    queryFn: () => list({ workspaceId }),
  });

  const watch = useSubscription(watchArtifactsSubscription, { workspaceId }, () => {
    void queryClient.invalidateQueries({ queryKey: ["artifacts", workspaceId] });
  });

  // Events missed while disconnected aren't replayed, so refetch each time the watch goes live.
  useEffect(() => {
    if (watch.status === "live") {
      void queryClient.invalidateQueries({ queryKey: ["artifacts", workspaceId] });
    }
  }, [watch.status, queryClient, workspaceId]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  async function copyInstructions() {
    try {
      await copyText(outputInstructions());
      toast.show("Instructions copied. Paste them into an agent's prompt.", { variant: "success" });
    } catch {
      toast.error("Could not copy the instructions.");
    }
  }

  const artifacts = listQuery.data?.artifacts ?? [];
  const selected = state.selectedId ? artifacts.find((a) => a.id === state.selectedId) : undefined;

  if (selected) {
    return (
      <ArtifactDetail
        workspaceId={workspaceId}
        record={selected}
        styles={styles}
        theme={theme}
        onBack={() => setState({ selectedId: null })}
      />
    );
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.headerTitle} numberOfLines={1}>
          Artifacts{artifacts.length > 0 ? ` (${artifacts.length})` : ""}
          {listQuery.data?.projectName ? (
            <Text style={styles.meta}> · {listQuery.data.projectName}</Text>
          ) : null}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Copy output instructions for agents"
          onPress={copyInstructions}
          style={styles.iconButton}
        >
          <Icon name="ClipboardCopy" size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh artifacts"
          onPress={() => void listQuery.refetch()}
          style={styles.iconButton}
        >
          <Icon name="RefreshCw" size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      {listQuery.isError ? (
        <Text style={styles.error}>
          {listQuery.error instanceof Error ? listQuery.error.message : "Could not load artifacts."}
        </Text>
      ) : listQuery.isPending ? (
        <Text style={[styles.meta, { padding: 16 }]}>Loading…</Text>
      ) : artifacts.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>No artifacts yet</Text>
          <Text style={styles.body}>
            Reports, research notes, images and spreadsheets that agents in this project save show up
            here. Chat replies that read like a document are saved too, marked "auto".
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy output instructions for agents"
            onPress={copyInstructions}
            style={styles.primaryButton}
          >
            <Text style={styles.primaryButtonText}>Copy output instructions</Text>
          </Pressable>
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.list}>
          {artifacts.map((record) => (
            <Pressable
              key={record.id}
              accessibilityRole="button"
              accessibilityLabel={`Open artifact ${record.title}`}
              onPress={() => setState({ selectedId: record.id })}
              style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
            >
              <Icon name={kindIcon(record.kind)} size={16} color={theme.colors.foregroundMuted} />
              <View style={styles.rowBody}>
                <Text style={styles.rowTitle} numberOfLines={2}>
                  {record.title}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {record.filename} · {formatWhen(record.updatedAt, now)}
                  {record.origin === "auto" ? " · auto" : ""}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {record.agentTitle ?? record.provider ?? "unknown agent"}
                  {record.workspaceName ? ` · ${record.workspaceName}` : ""}
                </Text>
              </View>
            </Pressable>
          ))}
        </ScrollView>
      )}
    </View>
  );
}
