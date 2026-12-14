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
  searchLabEntryHint: '该项属于高级实验版（开启后可在设置中查看和配置此能力）',
  searchSwitchToLab: '启用高级实验模式',
  hiddenCategoryHint: '当前为精简模式，切换到高级实验模式即可查看此分类。'
};

export const behaviorPresets = {
  title: '行为预设',
  keywords: '行为 预设 稳健 省钱 强探索 思考 上下文 技能 回顾 输入建议 preset steady frugal explore',
  desc: '一键调整 Agent 的思考深度、上下文保留、技能目录和自动建议。',
  apply: '应用预设',
  applying: '正在应用…',
  applied: '已保存「{name}」预设',
  active: '当前使用',
  custom: '自定义参数',
  customHint: '当前底层参数已手动调整，可随时重新选择预设覆盖。',
  saveFailed: '预设未全部保存，请重试。',
  partialFailed: '部分参数未保存（已保存 {ok} 项，失败 {failed} 项），已恢复原值，请重试。',
  steady: {
    name: '稳健 · 推荐',
    tagline: '适中思考，按需列出相关技能',
    desc: '使用适中的思考深度和上下文保留，开启自动回顾与输入建议。'
  },
  frugal: {
    name: '省钱',
    tagline: '精简上下文，关闭自动回顾和输入建议',
    desc: '降低思考深度，压缩较早的工具结果，限制重复工具调用。'
  },
  explore: {
    name: '强探索',
    tagline: '加深思考，保留更多工具结果，展开技能目录',
    desc: '提高思考深度与工具结果保留数量，向 Agent 提供完整技能目录。'
  }
};

export const editionMode = {
  title: '控制台模式',
  keywords: '精简版 实验版 版本 档位 standard lab edition profile 模块 module 按需 启用 领域 工厂',
  desc: '精简日常版保留常用功能，高级实验版展开全部实验设置与高级运维工具。',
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
