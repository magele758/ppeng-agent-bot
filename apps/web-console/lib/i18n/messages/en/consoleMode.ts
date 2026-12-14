export const consoleMode = {
  label: 'Console mode',
  standard: 'Standard',
  standardFull: 'Standard (Daily)',
  standardDesc: 'Clean, zero-tuning workspace keeping daily chat, Bots, Obsidian, Daydream, Sidechat, and A2UI.',
  lab: 'Lab',
  labFull: 'Lab (Experimental)',
  labDesc: 'Unlock all experimental settings, Software Factory, Swarm orchestration, domain packs, and advanced ops.',
  switchToLab: 'Switch to Lab mode',
  switchToStandard: 'Switch to Standard mode',
  currentBadge: 'Current: {mode}',
  searchLabBadge: 'Lab only',
  searchLabBanner: 'Search matched experimental settings. Switch to Lab mode to enable and manage them.',
  searchLabEntryHint: 'This setting belongs to Lab mode (switch to Lab mode to inspect and configure it).',
  searchSwitchToLab: 'Switch to Lab mode',
  hiddenCategoryHint: 'You’re in Standard mode. Switch to Lab mode to view this category.'
};

export const behaviorPresets = {
  title: 'Behavior presets',
  keywords: 'behavior preset steady frugal explore balanced cost reasoning context skills recap suggestions',
  desc: 'Adjust the Agent’s reasoning effort, retained context, skill catalog, and automatic suggestions in one step.',
  apply: 'Apply preset',
  applying: 'Applying…',
  applied: 'Saved the “{name}” preset',
  active: 'Active',
  custom: 'Custom',
  customHint: 'Low-level settings were customized manually. Pick a preset anytime to reapply.',
  saveFailed: 'Some preset settings could not be saved. Try again.',
  partialFailed: 'Partially saved ({ok} saved, {failed} failed). Reloaded previous values — please retry.',
  steady: {
    name: 'Steady · Recommended',
    tagline: 'Moderate reasoning with a shortlist of relevant skills',
    desc: 'Uses moderate reasoning and context retention, with automatic recaps and input suggestions enabled.'
  },
  frugal: {
    name: 'Frugal',
    tagline: 'Shorter context, with automatic recaps and input suggestions off',
    desc: 'Lowers reasoning effort, compacts older tool results, and limits repeated tool calls.'
  },
  explore: {
    name: 'Deep explore',
    tagline: 'Deeper reasoning, more tool results retained, and a full skill catalog',
    desc: 'Raises reasoning effort, retains more tool results, and exposes the full skill catalog to the Agent.'
  }
};

export const editionMode = {
  title: 'Console mode',
  keywords: 'standard lab edition profile mode module factory multi-agent domains self-heal device',
  desc: 'Standard shows everyday features, while Lab adds all experimental settings and advanced operations tools.',
  profileLabel: 'Active edition',
  standardTitle: 'Standard edition',
  standardDesc: 'Runs core chat, Bots, Obsidian, Daydream, Sidechat, and A2UI without idle experimental schedulers.',
  labTitle: 'Lab edition',
  labDesc: 'Enables all experimental settings, Software Factory, multi-agent orchestration, domain packs, and advanced diagnostics.',
  source: {
    kv: 'Saved setting',
    env: 'Environment',
    default: 'Default'
  },
  modulesTitle: 'Optional lab modules',
  modulesHint: 'Opt into individual modules while in Standard mode; all modules are active in Lab mode.',
  allActiveInLab: 'All active in Lab edition',
  saved: 'Saved, takes effect immediately',
  saveFailed: 'Could not save edition profile. Please try again.',
  loadFailed: 'Could not load edition profile; using local console mode.',
  modules: {
    'multi-agent': {
      title: 'Multi-agent orchestration',
      desc: 'Enables Swarm, Orchestrator workflows, DeepResearch, and team topology views.'
    },
    factory: {
      title: 'Software Factory',
      desc: 'Enables repository automation pipelines, workspace scheduling, and factory run views.'
    },
    'eval-and-extend': {
      title: 'Evaluation & extensions',
      desc: 'Enables dynamic tools, external discovery, Jev evolution, Langfuse tracing, and advanced tuning.'
    },
    domains: {
      title: 'Domain packs (SRE / Stock)',
      desc: 'Enables installed vertical Agent personas and read-only domain tools such as SRE and stock analysis.'
    },
    device: {
      title: 'Device & app control',
      desc: 'Enables local computer use (LCU), macOS app control, and other direct desktop automation tools.'
    },
    'self-heal': {
      title: 'Self-heal & evolution ops',
      desc: 'Enables background self-healing, isolated test-and-fix runs, regression monitoring, and release ops.'
    }
  }
};
