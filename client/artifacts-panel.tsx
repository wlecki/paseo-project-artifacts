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
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Image, Platform, Pressable, type ScrollView as NativeScrollView, Text, View } from "react-native";
import { z } from "zod";
import {
  REMOVED_RETENTION_DAYS,
  type ArtifactRecord,
  type RemovedArtifactRecord,
  deleteArtifactRpc,
  listArtifactsRpc,
  openArtifactRpc,
  outputInstructions,
  previewArtifactRpc,
  restoreArtifactRpc,
  unavailableMessage,
  watchArtifactsSubscription,
} from "../shared/artifacts";
import { blockSeparator, chatTextRpc, fullTextBlock, referenceLine, selectionBlock } from "../shared/chat";
import { formatSize, formatWhen, kindIcon } from "./format";
import { selectionAddToChat } from "./web-selection";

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
      footerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: pad,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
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
  disabled,
  onPress,
}: {
  styles: Styles;
  theme: Theme;
  icon: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, danger ? styles.buttonDanger : null, disabled ? { opacity: 0.5 } : null]}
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
  const title = useAgent(agentRef, agentLabel) ?? "agent";
  const [composer] = useComposers({ agentId: agentRef.id });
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
  const scrollRef = useRef<NativeScrollView>(null);
  // On web, nativeID becomes the DOM id. One per mounted detail view, so the selection popup finds its preview.
  const previewId = `artifact-preview-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const detailId = `${previewId}-detail`;
  const scrollY = useRef(0);
  const pickerY = useRef<number | null>(null);
  const returnY = useRef<number | null>(null);

  useEffect(() => {
    if (chatOpen) return;
    pickerY.current = null;
    if (returnY.current !== null) {
      scrollRef.current?.scrollTo({ y: returnY.current, animated: false });
      returnY.current = null;
    }
  }, [chatOpen]);

  // The popup's listeners outlive renders, so they call the latest handler through a ref.
  const addSelectionRef = useRef<(text: string) => void>(() => undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => selectionAddToChat(previewId, detailId, (text) => addSelectionRef.current(text)), [previewId, detailId]);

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
    onSuccess: async ({ deleted }) => {
      await queryClient.invalidateQueries({ queryKey: ["artifacts", workspaceId] });
      if (deleted) toast.show("Artifact deleted", { variant: "success" });
      else toast.error("This artifact was already deleted or removed.");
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

  /**
   * Every "Add to chat" path ends here: the focused chat, else the chat picker, else the clipboard.
   * `getText` returns null when it failed (and showed its own error).
   */
  async function addToChat(getText: () => Promise<string | null>) {
    if (chatBusyRef.current) {
      toast.show("Still reading the artifact, try again in a moment");
      return;
    }
    chatBusyRef.current = true;
    setChatBusy(true);
    const id = record.id;
    let text: string | null;
    try {
      text = await getText();
    } finally {
      chatBusyRef.current = false;
      if (mountedRef.current) setChatBusy(false);
    }
    // Reading failed, or the user left this artifact while the text loaded: don't add it anywhere.
    if (text === null || !mountedRef.current || recordIdRef.current !== id) return;
    // Read the latest state: the focused chat may have changed during the request.
    const target = focusedRef.current;
    if (target) {
      addToComposer(target, text);
      const name = composerNames.get(target);
      toast.show(name ? `Added to ${name}` : "Added to chat", { variant: "success" });
      returnY.current = null;
      setPending(null);
      setChatOpen(false);
      return;
    }
    // Count only chats that have a composer: archived agents have none.
    if (composerNames.size === 0) {
      returnY.current = null;
      setPending(null);
      setChatOpen(false);
      await copyFallback(text, "Copied. There is no chat in this workspace to add it to.");
      return;
    }
    setPending(text);
    setChatOpen(true);
    // The picker sits above the preview, maybe out of view after selecting text further down.
    if (!chatOpen) returnY.current = scrollY.current;
    else if (pickerY.current !== null) scrollRef.current?.scrollTo({ y: pickerY.current, animated: true });
  }

  function addArtifact(mode: "reference" | "full") {
    void addToChat(async () => {
      try {
        const result = await chatText({ workspaceId, id: record.id, withText: mode === "full" });
        return mode === "full" && result.text !== null
          ? `${fullTextBlock(record, result.path, result.text, result.truncated)}\n\n`
          : referenceLine(record, result.path);
      } catch (error) {
        if (mountedRef.current) toast.error(error instanceof Error ? error.message : "Could not read the artifact.");
        return null;
      }
    });
  }

  addSelectionRef.current = (selected) => {
    void addToChat(async () => `${selectionBlock(record.title, selected)}\n\n`);
  };

  const targets = agentRefs.map((agentRef) => (
    <AgentTarget
      key={agentRef.key}
      agentRef={agentRef}
      showButton={chatOpen && pending !== null}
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
      <ScrollView
        ref={scrollRef}
        nativeID={detailId}
        contentContainerStyle={styles.detail}
        scrollEventThrottle={100}
        onScroll={(event) => {
          scrollY.current = event.nativeEvent.contentOffset.y;
        }}
      >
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
              returnY.current = null;
              setChatOpen(!chatOpen);
            }}
          />
          <ActionButton
            styles={styles}
            theme={theme}
            icon="Trash2"
            label={confirmDelete ? "Confirm delete" : "Delete permanently"}
            danger
            disabled={deleteMutation.isPending}
            onPress={() => {
              if (confirmDelete) deleteMutation.mutate();
              else setConfirmDelete(true);
            }}
          />
        </View>
        {chatOpen || (Platform.OS === "web" && isText) ? (
          <View
            style={chatOpen ? styles.chatBox : { display: "none" }}
            onLayout={(event) => {
              if (!chatOpen) return;
              const { y } = event.nativeEvent.layout;
              if (pickerY.current === null && pending !== null) {
                scrollRef.current?.scrollTo({ y, animated: true });
              }
              pickerY.current = y;
            }}
          >
            {!chatOpen ? null : pending === null ? (
              <View style={styles.chatRow}>
                <Text style={styles.meta}>{chatBusy ? "Reading…" : "Add to chat as:"}</Text>
                <ActionButton
                  styles={styles}
                  theme={theme}
                  icon="Link"
                  label="Reference"
                  onPress={() => addArtifact("reference")}
                />
                {isText ? (
                  <ActionButton
                    styles={styles}
                    theme={theme}
                    icon="Quote"
                    label="Full text"
                    onPress={() => addArtifact("full")}
                  />
                ) : null}
              </View>
            ) : (
              <Text style={styles.meta}>No chat is focused. Pick one in this workspace:</Text>
            )}
            <View style={pending === null ? { display: "none" } : styles.chatRow}>{targets}</View>
            {chatOpen && pending !== null ? (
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
          <View style={styles.previewBox} nativeID={previewId}>
            <Markdown>{data.text}</Markdown>
          </View>
        ) : data?.kind === "text" ? (
          <View style={styles.previewBox} nativeID={previewId}>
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

function removedBy(record: RemovedArtifactRecord): string {
  return record.removal.agentTitle ?? record.removal.provider ?? "an agent";
}

/** Artifacts agents removed, with Restore. They are deleted for good when they expire. */
function RemovedList({
  workspaceId,
  removed,
  styles,
  theme,
  now,
  onBack,
}: {
  workspaceId: string;
  removed: RemovedArtifactRecord[];
  styles: Styles;
  theme: Theme;
  now: number;
  onBack: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const restore = useRpc(restoreArtifactRpc);
  const restoreMutation = useMutation({
    mutationFn: (id: string) => restore({ workspaceId, id }),
    onSuccess: async ({ status }) => {
      await queryClient.invalidateQueries({ queryKey: ["artifacts", workspaceId] });
      if (status === "restored") toast.show("Artifact restored", { variant: "success" });
      else if (status === "already-live") toast.show("This artifact is already in the list.");
      else if (status === "file-missing") toast.error("This artifact can't be restored. Its file is gone.");
      else toast.error("This artifact is no longer in Recently removed. It was restored or has expired.");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Could not restore."),
  });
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
          Recently removed{removed.length > 0 ? ` (${removed.length})` : ""}
        </Text>
      </View>
      <ScrollView contentContainerStyle={styles.list}>
        <Text style={[styles.body, { paddingHorizontal: 16, paddingVertical: 8 }]}>
          Agents removed these. Each one is deleted for good {REMOVED_RETENTION_DAYS} days after it was removed.
        </Text>
        {removed.length === 0 ? (
          <Text style={[styles.meta, { padding: 16 }]}>Nothing was removed.</Text>
        ) : (
          removed.map((record) => (
            <View key={record.id} style={styles.row}>
              <Icon name={kindIcon(record.kind)} size={16} color={theme.colors.foregroundMuted} />
              <View style={styles.rowBody}>
                <Text style={styles.rowTitle} numberOfLines={2}>
                  {record.title}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {record.filename} · removed {formatWhen(record.removal.at, now)} by {removedBy(record)}
                </Text>
                {record.removal.reason ? (
                  <Text style={styles.meta} numberOfLines={2}>
                    {record.removal.reason}
                  </Text>
                ) : null}
              </View>
              <ActionButton
                styles={styles}
                theme={theme}
                icon="Undo2"
                label="Restore"
                disabled={restoreMutation.isPending}
                onPress={() => restoreMutation.mutate(record.id)}
              />
            </View>
          ))
        )}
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
  const [showRemoved, setShowRemoved] = useState(false);
  // The app knows when a workspace has no project (Paseo 0.22+), so there's nothing to ask for.
  const noProject = useWorkspace(workspaceId, (workspace) => workspace.projectId == null) === true;

  const listQuery = useQuery({
    queryKey: ["artifacts", workspaceId],
    queryFn: () => list({ workspaceId }),
    enabled: !noProject,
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

  const ready = listQuery.data?.status === "ready" ? listQuery.data : null;
  const unavailable = noProject
    ? unavailableMessage("no-project")
    : listQuery.data?.status === "unavailable"
      ? listQuery.data.message
      : null;
  const artifacts = ready?.artifacts ?? [];
  const removed = ready?.removed ?? [];
  const selected = state.selectedId ? artifacts.find((a) => a.id === state.selectedId) : undefined;

  if (showRemoved && ready && unavailable === null) {
    return (
      <RemovedList
        workspaceId={workspaceId}
        removed={removed}
        styles={styles}
        theme={theme}
        now={now}
        onBack={() => setShowRemoved(false)}
      />
    );
  }

  if (selected && unavailable === null) {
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
          {ready?.projectName ? <Text style={styles.meta}> · {ready.projectName}</Text> : null}
        </Text>
        {unavailable === null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy output instructions for agents"
            onPress={copyInstructions}
            style={styles.iconButton}
          >
            <Icon name="ClipboardCopy" size={16} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh artifacts"
          onPress={() => void listQuery.refetch()}
          style={styles.iconButton}
        >
          <Icon name="RefreshCw" size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      {unavailable !== null ? (
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>No artifacts in this workspace</Text>
          <Text style={styles.body}>{unavailable}</Text>
          <Text style={styles.body}>Open a workspace that belongs to a project to see its artifacts.</Text>
        </View>
      ) : listQuery.isError ? (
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
          {removed.length > 0 ? (
            <RemovedLink styles={styles} theme={theme} count={removed.length} onPress={() => setShowRemoved(true)} />
          ) : null}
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
          {removed.length > 0 ? (
            <RemovedLink styles={styles} theme={theme} count={removed.length} onPress={() => setShowRemoved(true)} />
          ) : null}
        </ScrollView>
      )}
    </View>
  );
}

function RemovedLink({
  styles,
  theme,
  count,
  onPress,
}: {
  styles: Styles;
  theme: Theme;
  count: number;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Show ${count} recently removed artifact${count === 1 ? "" : "s"}`}
      onPress={onPress}
      style={({ pressed }) => [styles.footerRow, pressed ? styles.rowPressed : null]}
    >
      <Icon name="Trash2" size={14} color={theme.colors.foregroundMuted} />
      <Text style={styles.meta}>Recently removed ({count})</Text>
    </Pressable>
  );
}
