import { PluginAttachmentSearchPayloadSchema, defineAttachmentSource, defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ATTACH_RESOURCE_TYPE = "artifact";

/**
 * Search for the composer's "Attach project artifact" picker. Paseo sends only the query text,
 * so the server searches the artifacts of every project on the host.
 */
export const searchArtifactsRpc = defineRpc({
  name: "artifacts.search",
  input: z.object({ query: z.string().default("") }),
  output: PluginAttachmentSearchPayloadSchema,
});

export const artifactAttachmentSource = defineAttachmentSource({
  id: "artifact",
  title: "Project artifact",
  icon: "Package",
  pickerTitle: "Attach project artifact",
  searchPlaceholder: "Search artifacts by title",
  search: searchArtifactsRpc,
});
