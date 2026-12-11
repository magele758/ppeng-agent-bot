export const consoleMode = {
  label: '控制台模式',
  standard: '精简版',
  standardFull: '精简日常版',
  standardDesc: '清爽零调优，保留日常对话、Bot、Obsidian、Daydream、Sidechat 与 A2UI 能力。',
  lab: '实验版',
  labFull: '高级实验版',
  labDesc: '展开全部实验设置、软件工厂、Swarm 编排、领域包与高级运维诊断。',
  switchToLab: '切换到高级实验版',
  switchToStandard: '切换回精简日常版',
  currentBadge: '当前：{mode}',
  searchLabBadge: '高级实验项',
  searchLabBanner: '搜索结果包含高级实验项，切换至高级实验版即可启用与管理。',
  searchLabEntryHint: '该项属于高级实验模式',
  searchSwitchToLab: '一键切到高级实验版'
};

export const behaviorPresets = {
  title: '行为预设',
  keywords: '行为 预设 稳健 省钱 强探索 思考 轮数 工具 调用 preset steady frugal explore',
  desc: '无需逐项微调底层参数，一键选择符合日常习惯的 Agent 行动风格；保存后立即生效。',
  apply: '应用预设',
  applying: '正在应用…',
  applied: '已应用「{name}」预设',
  active: '当前使用',
  custom: '自定义参数',
  customHint: '当前底层参数已手动调整，可随时重新选择预设覆盖。',
  saveFailed: '应用预设失败，请重试。',
  steady: {
    name: '稳健',
    tagline: '均衡可靠，适合绝大多数日常任务',
    desc: '保持适中的思考深度与行动轮数，平衡回复质量、速度与消耗，适合日常问答、协作与常规开发。'
  },
  frugal: {
    name: '省钱',
    tagline: '精简轮数与思考，控制 Token 消耗',
    desc: '收紧单次任务的行动轮数与上下文预算，减少非必要工具往返，适合高频轻问答与成本敏感场景。'
  },
  explore: {
    name: '强探索',
    tagline: '更深思考与更宽步数，攻克复杂难题',
    desc: '放宽思考投入、工具探索与最大轮数上限，让 Agent 充分查证并多步拆解，适合复杂排障与深度调研。'
  }
};

export const editionMode = {
  title: '运行版本与模块',
  keywords: '精简版 实验版 版本 档位 standard lab edition profile 模块 module 按需 启用 领域 工厂',
  desc: '控制精简日常版与高级实验版切换，也可在精简版下按需单独启用某个高级实验模块。',
  profileLabel: '当前档位',
  standardTitle: '精简日常版（Standard）',
  standardDesc: '仅运行核心对话、Bot、Obsidian、Daydream、Sidechat 与 A2UI，关闭未启用实验模块的后台调度。',
  labTitle: '高级实验版（Lab）',
  labDesc: '全量开启实验设置、软件工厂、多 Agent 编排、领域包与高级诊断工具。',
  source: {
    kv: '已保存配置',
    env: '环境变量',
    default: '默认档位'
  },
  modulesTitle: '按需启用高级模块',
  modulesHint: '在精简版下可按需勾选单个模块；切至高级实验版后将全部启用。',
  allActiveInLab: '高级实验版下已全部激活',
  saved: '已保存，立即生效',
  saveFailed: '保存运行档位失败，请重试。',
  loadFailed: '读取运行档位失败，已回退本地模式。',
  modules: {
    'multi-agent': {
      title: '多 Agent 编排与协作',
      desc: '启用 Swarm 蜂群、Orchestrator 多步编排、DeepResearch 深度研究与团队拓扑视图。'
    },
    factory: {
      title: '软件工厂',
      desc: '启用面向代码仓的持续交付流水线、工作区调度与工厂运行视图。'
    },
    'eval-and-extend': {
      title: '评测与能力扩展',
      desc: '启用动态工具、外部能力发现、Jev 演进管线、Langfuse 追踪与高级策略调优。'
    },
    domains: {
      title: '领域包（SRE / 金融等）',
      desc: '启用已安装的垂直领域 Agent 角色与只读查询工具包（如 SRE、股票分析）。'
    },
    device: {
      title: '本机设备与应用控制',
      desc: '启用本机桌面操作（LCU）、macOS 应用控制等直接操作本机界面的能力。'
    },
    'self-heal': {
      title: '自愈与演进运维',
      desc: '启用后台自愈调度、自动隔离测试修复、回归监控与版本发布运维工具。'
    }
  }
};
