import fs from "fs";
import { parse } from "path";
import { getMainWindow } from "../main-window";
import {
  childProcesses,
  savedCustomModelsPath,
  setStopped,
  stopped,
} from "../utils/config-variables";
import logit from "../utils/logit";
import { spawnUpscayl } from "../utils/spawn-upscayl";
import { getSingleImageArguments } from "../utils/get-arguments";
import slash from "../utils/slash";
import { modelsPath } from "../utils/get-resource-paths";
import { ELECTRON_COMMANDS } from "../../common/electron-commands";
import { BatchUpscaylPayload } from "../../common/types/types";
import showNotification from "../utils/show-notification";
import { MODELS } from "../../common/models-list";
import { copyMetadata } from "../utils/copy-metadata";
import { imageFormats } from "../../common/image-formats";

type BatchUpscaylFile = {
  fileNameWithExt: string;
  inputFilePath: string;
  outFile: string;
};

const getBatchOutputFilePath = (
  outputFolderPath: string,
  fileNameWithExt: string,
  saveImageAs: string,
) => `${outputFolderPath}${slash}${parse(fileNameWithExt).name}.${saveImageAs}`;

const getBatchUpscaylFiles = (
  inputDir: string,
  outputFolderPath: string,
  saveImageAs: string,
): BatchUpscaylFile[] =>
  fs
    .readdirSync(inputDir)
    .filter((fileNameWithExt) => {
      const inputFilePath = `${inputDir}${slash}${fileNameWithExt}`;
      const extension = parse(fileNameWithExt).ext
        .replace(".", "")
        .toLowerCase();

      return (
        fs.statSync(inputFilePath).isFile() &&
        imageFormats.includes(extension as (typeof imageFormats)[number])
      );
    })
    .map((fileNameWithExt) => ({
      fileNameWithExt,
      inputFilePath: `${inputDir}${slash}${fileNameWithExt}`,
      outFile: getBatchOutputFilePath(
        outputFolderPath,
        fileNameWithExt,
        saveImageAs,
      ),
    }));

const getProgressFromData = (data: string) => {
  const progress = data.trim().match(/^(\d+(?:\.\d+)?)%?$/);
  if (!progress) return null;

  return Number(progress[1]);
};

const isCompletedOutputFile = (outFile: string) =>
  fs.existsSync(outFile) &&
  fs.statSync(outFile).isFile() &&
  fs.statSync(outFile).size > 0;

const batchUpscayl = async (event, payload: BatchUpscaylPayload) => {
  const mainWindow = getMainWindow();
  if (!mainWindow) return;

  const tileSize = payload.tileSize;
  const compression = payload.compression;
  const ttaMode = payload.ttaMode;
  const scale = payload.scale;
  const useCustomWidth = payload.useCustomWidth;
  const customWidth = useCustomWidth ? payload.customWidth : "";
  const model = payload.model;
  const gpuId = payload.gpuId;
  const saveImageAs = payload.saveImageAs;
  // GET THE IMAGE DIRECTORY
  let inputDir = decodeURIComponent(payload.batchFolderPath);
  // GET THE OUTPUT DIRECTORY
  let outputFolderPath = decodeURIComponent(payload.outputPath);
  const outputFolderName = `upscayl_${saveImageAs}_${model}_${
    useCustomWidth ? `${customWidth}px` : `${scale}x`
  }`;
  outputFolderPath += slash + outputFolderName;
  // CREATE THE OUTPUT DIRECTORY
  if (!fs.existsSync(outputFolderPath)) {
    fs.mkdirSync(outputFolderPath, { recursive: true });
  }

  const isDefaultModel = model in MODELS;
  const upscaylFiles = getBatchUpscaylFiles(
    inputDir,
    outputFolderPath,
    saveImageAs,
  );
  const completedFiles = upscaylFiles.filter(({ outFile }) =>
    isCompletedOutputFile(outFile),
  );
  const pendingFiles = upscaylFiles.filter(
    ({ outFile }) => !isCompletedOutputFile(outFile),
  );

  logit(
    "📁 Batch resume check: ",
    JSON.stringify({
      total: upscaylFiles.length,
      completed: completedFiles.length,
      pending: pendingFiles.length,
      outputFolderPath,
    }),
  );

  setStopped(false);
  let failed = false;
  let encounteredError = false;
  let completedCount = completedFiles.length;

  const updateBatchProgress = (currentFileProgress = 0) => {
    if (upscaylFiles.length === 0) return;

    const overallProgress =
      ((completedCount + currentFileProgress / 100) / upscaylFiles.length) *
      100;
    const progressText = `${Math.min(overallProgress, 100).toFixed(2)}%`;

    mainWindow.setProgressBar(overallProgress / 100);
    mainWindow.webContents.send(
      ELECTRON_COMMANDS.FOLDER_UPSCAYL_PROGRESS,
      progressText,
    );
  };

  const onData = (data: any, currentCompletedCount = completedCount) => {
    if (!mainWindow) return false;
    data = data.toString();
    const currentFileProgress = getProgressFromData(data);

    if (currentFileProgress !== null) {
      completedCount = currentCompletedCount;
      updateBatchProgress(currentFileProgress);
    } else {
      mainWindow.webContents.send(
        ELECTRON_COMMANDS.FOLDER_UPSCAYL_PROGRESS,
        data.toString(),
      );
    }

    if (
      (data as string).includes("Error") ||
      (data as string).includes("failed")
    ) {
      logit("❌ ", data);
      encounteredError = true;
      onError(data);
      return true;
    } else if (data.includes("Resizing")) {
      mainWindow.webContents.send(ELECTRON_COMMANDS.SCALING_AND_CONVERTING);
    }

    return false;
  };
  const onError = (data: any) => {
    if (!mainWindow) return;
    mainWindow.setProgressBar(-1);
    mainWindow.webContents.send(
      ELECTRON_COMMANDS.FOLDER_UPSCAYL_PROGRESS,
      data.toString(),
    );
    failed = true;
    mainWindow &&
      mainWindow.webContents.send(
        ELECTRON_COMMANDS.UPSCAYL_ERROR,
        `Error upscaling images! ${data}`,
      );
    return;
  };

  const copyBatchMetadata = async () => {
    if (!payload.copyMetadata) return;

    logit("🏷️ Copying metadata...");
    for (const { inputFilePath, outFile } of upscaylFiles) {
      if (!isCompletedOutputFile(outFile) || !fs.existsSync(inputFilePath)) {
        continue;
      }

      try {
        await copyMetadata(inputFilePath, outFile);
        logit("✅ Metadata copied to: ", outFile);
      } catch (error) {
        logit("❌ Error copying metadata: ", error);
        mainWindow.webContents.send(ELECTRON_COMMANDS.METADATA_ERROR, error);
      }
    }
  };

  const runUpscaylForFile = async ({
    fileNameWithExt,
    outFile,
  }: BatchUpscaylFile) =>
    new Promise<void>((resolve, reject) => {
      const upscayl = spawnUpscayl(
        getSingleImageArguments({
          inputDir,
          fileNameWithExt,
          outFile,
          modelsPath: isDefaultModel
            ? modelsPath
            : (savedCustomModelsPath ?? modelsPath),
          model,
          gpuId,
          saveImageAs,
          scale,
          customWidth,
          compression,
          tileSize,
          ttaMode,
        }),
        logit,
      );
      const currentCompletedCount = completedCount;
      let settled = false;

      childProcesses.push(upscayl);

      const rejectOnce = (data: any) => {
        if (settled) return;
        settled = true;
        upscayl.kill();
        reject(data);
      };
      const resolveOnce = () => {
        if (settled) return;
        settled = true;
        upscayl.kill();
        resolve();
      };

      upscayl.process.stderr.on("data", (data) => {
        const hasError = onData(data, currentCompletedCount);
        if (hasError) {
          rejectOnce(data);
        }
      });
      upscayl.process.on("error", rejectOnce);
      upscayl.process.on("close", () => {
        if (failed) {
          return rejectOnce(`Error upscaling image: ${fileNameWithExt}`);
        }

        resolveOnce();
      });
    });

  if (upscaylFiles.length === 0) {
    onError("No supported images found in the selected folder.");
    return;
  }

  try {
    updateBatchProgress();

    for (const upscaylFile of pendingFiles) {
      if (stopped) break;

      logit("🚧 Batch upscayling: ", upscaylFile.inputFilePath);
      await runUpscaylForFile(upscaylFile);
      if (stopped) break;

      completedCount += 1;
      updateBatchProgress();
    }

    if (!mainWindow) return;
    if (!failed && !stopped) {
      logit("💯 Done upscaling");
      await copyBatchMetadata();
      mainWindow.setProgressBar(-1);
      mainWindow.webContents.send(
        ELECTRON_COMMANDS.FOLDER_UPSCAYL_DONE,
        outputFolderPath,
      );
      if (!encounteredError) {
        showNotification("Upscayled", "Images upscayled successfully!");
      } else {
        showNotification(
          "Upscayled",
          "Images were upscayled but encountered some errors!",
        );
      }
    } else {
      mainWindow.setProgressBar(-1);
    }
  } catch (error) {
    if (!failed) {
      onError(error);
    }
  }
};

export default batchUpscayl;
