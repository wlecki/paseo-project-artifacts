import {
  type PluginWorkspacePanelProps,
  useRpc,
  useSubscription,
  useTabState,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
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
  const [confirmDelete, setConfirmDelete] = useState(false);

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
            icon="Trash2"
            label={confirmDelete ? "Confirm delete" : "Delete"}
            danger
            onPress={() => {
              if (confirmDelete) deleteMutation.mutate();
              else setConfirmDelete(true);
            }}
          />
        </View>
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
            Reports, research notes, images and spreadsheets that agents in any workspace of this project
            save with the artifacts_save tool show up here. Agents get the tool automatically when their
            session opens. Final replies that read like a document are saved here too, marked "auto", while
            "Save finished answers automatically" is on in the plugin settings.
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
