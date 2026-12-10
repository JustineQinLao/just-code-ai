import * as fs from 'fs';
import * as path from 'path';

// <root>/.justcode/center-plugin: a local Claude Code plugin named "jc" for the control center's quick chats. Its
// /jc:sprint skill turns a goal into a sprint on the board. Files are rewritten only when their text changed;
// nothing outside this folder is touched (.justcode/ is ignored by Git).
export const centerPluginDir = (root: string) => path.join(root, '.justcode', 'center-plugin');

export const SPRINT_SKILL = `---
name: sprint
description: Plan a JustCode sprint for a goal and add it to this project's sprint board as a draft that runs only when the user presses Run. Use when the user types /jc:sprint, or asks to make, plan or start a sprint.
argument-hint: <goal>
---

# Plan a sprint

Goal: $ARGUMENTS

1. No goal given, or a product decision is missing that changes the tasks: ask at most 3 questions as a fenced \`\`\`justcode-ask JSON array of {"q":"...","options":["suggested answer (suggested)","other answer"]}, then stop.
2. Read only what you need to plan well: the README, the project layout and the files the goal touches. Do not edit files, run the app, install anything or commit.
3. Split the goal into 2 to 8 ordered tasks. Each task is small enough to build, test and review in one round, and leaves the project working. Put setup or data model work first and tests with the code they test.
4. Write each task's acceptance as one observable check ("GET /api/tiers returns every tier with its price"), not as an activity.
5. Reply with one or two plain sentences, then exactly one fenced block, and nothing after it:

\`\`\`justcode-sprint
{"name":"short name, 2 to 5 words","goal":"what the sprint achieves, one sentence","tasks":[{"title":"short imperative title","acceptance":"how to tell it is done"}]}
\`\`\`

JustCode adds the sprint to the board under Planning. The user can edit the tasks, then presses Run: each task is built, tested and reviewed in its own branch, and the user merges at the end.
`;

export function ensureCenterPlugin(root: string) {
  const dir = centerPluginDir(root);
  const files: Array<[string, string]> = [
    [path.join('.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'jc', description: 'JustCode control center skills', version: '1.0.0' }, null, 2) + '\n'],
    [path.join('skills', 'sprint', 'SKILL.md'), SPRINT_SKILL],
  ];
  for (const [rel, text] of files) {
    const file = path.join(dir, rel);
    let same = false; try { same = fs.readFileSync(file, 'utf8') === text; } catch { /* missing */ }
    if (!same) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  }
  return dir;
}
