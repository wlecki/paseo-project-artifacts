import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  deleteArtifactRpc,
  listArtifactsRpc,
  openArtifactRpc,
  previewArtifactRpc,
  watchArtifactsSubscription,
} from "./shared/artifacts";
import { handleDelete, handleList, handleOpen, handlePreview, handleWatch } from "./server/handlers";
import { registerCaptureHook } from "./server/capture";
import { registerSessionHook } from "./server/hook";
import { registerPermissionHook } from "./server/permissions";
import { registerArtifactSettings } from "./server/settings";

export default function contribute(server: PluginServerContext) {
  server.handle(listArtifactsRpc, handleList);
  server.handle(previewArtifactRpc, handlePreview);
  server.handle(openArtifactRpc, handleOpen);
  server.handle(deleteArtifactRpc, handleDelete);
  server.handle(watchArtifactsSubscription, handleWatch);
  const stopSettings = registerArtifactSettings(server);
  const removeSessionHook = registerSessionHook(server);
  const removePermissionHook = registerPermissionHook(server);
  const removeCaptureHook = registerCaptureHook(server);
  return () => {
    stopSettings();
    removeSessionHook();
    removePermissionHook();
    removeCaptureHook();
  };
}
