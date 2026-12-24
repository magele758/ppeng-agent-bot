import { sidechat } from './sidechat.ts';
import { sidechatSource } from './sidechatSource.ts';
import { coaching } from './coaching.ts';
import { daydream } from './daydream.ts';
import { botSettings } from './botSettings.ts';
import { learning } from './learning.ts';
import { mobile } from './mobile.ts';
import { goals } from './goals.ts';
import { polish } from './polish.ts';
import { factory } from './factory.ts';
import { botWork } from './botWork.ts';
import { externalAgents } from './externalAgents.ts';
import { realtimeVoice } from './realtimeVoice.ts';
import { media } from './media.ts';
import type { Messages } from '../types.ts';
import { agents } from './agents.ts';
import { knowledge } from './knowledge.ts';
import { settings } from './settings.ts';
import { settingsEntries } from './settingsEntries.ts';
import { shell } from './shell.ts';
import { tasks } from './tasks.ts';
import { auth } from './auth.ts';
import { common } from './common.ts';
import { configMessages } from './config.ts';
import { memory } from './memory.ts';
import { modelFallback } from './modelFallback.ts';
import { more } from './more.ts';
import { nav } from './nav.ts';
import { ops } from './ops.ts';
import { play } from './play.ts';
import { chatPage } from './chatPage.ts';
import { skillProposals } from './skillProposals.ts';
import { teams } from './teams.ts';
import { behaviorPresets, consoleMode, editionMode } from './consoleMode.ts';
import { lite } from './lite.ts';
import { stageABridge } from './stageABridge.ts';

export const en = {
  sidechatSource,
  sidechat,
  coaching,
  daydream,
  botSettings,
  learning,
  mobile,
  goals,
  polish,
  factory,
  externalAgents,
  realtimeVoice,
  media,
  botWork,
  common,
  auth,
  nav,
  play,
  chatPage,
  more,
  memory,
  teams,
  ops,
  skillProposals,
  modelFallback,
  config: configMessages,
  shell,
  settings,
  settingsEntries,
  agents,
  tasks,
  knowledge,
  consoleMode,
  behaviorPresets,
  editionMode,
  lite,
  stageABridge
} as const satisfies Messages;
