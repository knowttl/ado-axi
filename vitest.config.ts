import type { Reporter, RunnerTask } from "vitest";
import { defineConfig } from "vitest/config";

function checkTask(task: RunnerTask, path: string) {
  const name = `${path} > ${task.name}`;
  if (task.type === "suite") {
    for (const child of task.tasks) checkTask(child, name);
    return;
  }
  const state = task.result?.state ?? task.mode;
  if (state === "skip" || state === "todo") {
    console.error(`Unexpected ${state}: ${name}`);
    process.exitCode = 1;
  }
}

let filtered = false;
const rejectSkipped: Reporter = {
  onInit({ config }) {
    filtered = !!config.testNamePattern;
  },
  onFinished(files) {
    if (filtered) return;
    for (const file of files) {
      for (const task of file.tasks) checkTask(task, file.name);
    }
  },
};

export default defineConfig({
  test: {
    include: ["**/*.{test,spec}.{ts,tsx,cts,mts,?(c|m)js?(x)}"],
    reporters: ["default", rejectSkipped],
  },
});
