export const settingsEntries = {
  toolExposure: {
  searchStrategy: '工具检索策略',
  searchLegacy: '原有关键词',
  searchEnhanced: '增强检索（实验）',
  searchHint: '仅影响渐进加载。全量模式可作为基线；渐进模式可比较原有关键词与增强检索。增强检索支持常见中英文同义词、已加载工具查询和分类浏览，不是通用语义搜索。切换自动保存，下一次搜索生效。请用新会话比较，避免已加载工具影响结果。',

  "title": "工具提供方式",
  "keywords": "工具 全量 渐进 分层 搜索 加载 tool search",
  "desc": "日常工具常驻，其他能力按需加载。全量模式提供当前允许且配置可用的全部业务工具。",
  "mode": "工具提供方式",
  "progressive": "渐进加载",
  "full": "全量可用工具",
  "discoveryHint": "外部服务发现独立控制网络服务探查，关闭它不会切换工具提供方式。",
  "agent": "固定能力包的 Agent",
  "pins": "固定常驻能力包（不改变权限）",
  "session": "查看会话",
  "preview": "新会话预览",
  "viewMode": "当前提供方式",
  "registered": "已注册",
  "available": "当前可用",
  "provided": "已提供",
  "pending": "待加载",
  "unavailable": "不可用",
  "details": "逐项工具与原因",
  "tool": "工具",
  "tier": "层级",
  "state": "状态或原因",
  "not_configured": "未配置",
  "disabled": "已禁用",
  "not_allowed": "白名单不允许",
  "policy": "策略限制",
  "not_loaded": "尚未加载",
  "clear": "清除当前会话临时加载",
  "refresh": "刷新",
  "saved": "已保存，下次模型请求生效",
  "error": "操作失败，请重试",
  "modeReason": "当前模式不适用"
},

  computerUse: {"title": "本机桌面操作（LCU）", "desc": "让 Agent 使用本机桌面应用。需要已安装 LCU 和 ChatGPT，应用授权由你决定。", "keywords": "LCU 桌面 电脑操作 截图 TextEdit", "enabled": "启用本机桌面操作", "hint": "关闭后不再暴露桌面工具。每个对话独立授权，同一桌面按回合排队；浏览器和音频未启用。"},
  realtimeVoice: { title: '实时语音', keywords: '实时语音 全双工 音频 通话 fish-realtime 音色', desc: '配置 OpenAI Realtime GA（fish-realtime）全双工语音通话。' },
  appControl: {"title": "macOS 应用控制", "desc": "让 Agent 激活本机应用、向当前应用输入文字，或发送少量按键。仅 macOS。", "keywords": "macOS 应用控制 Apple Events 自动化 按键", "enabled": "启用 macOS 应用控制", "hint": "默认关闭。打开后只能激活应用、输入文字，或发送回车、Tab、Esc、方向键、拷贝和粘贴。每次动作仍需在 Lab 批准。首次使用时 macOS 可能弹出权限询问，这个开关不会预先授权。其它系统会提示不可用。"},
  externalAi: {
    title: '本机编程助手',
    desc: '让 Bot 在面对多文件重构、深度调试或复杂编码任务时，委派给本机已安装的编程助手 CLI（Claude Code / Codex / Cursor Agent），避免在 Bot 对话循环里硬扛复杂改动。',
    keywords: '本机编程助手 外部编程助手 coding agent claude codex cursor cli 深度编码 重构',
    detectedTitle: '本机检测到的 CLI',
    installed: '已安装',
    notInstalled: '未安装',
    enabled: '启用本机编程助手工具',
    enabledHint: '关闭时工具不可见。打开后保存立即生效，无需重启；普通非 Bot 会话仍默认隔离，每次调用在自动/询问模式下仍需人工批准。',
    allowInBotChats: '允许 Bot 聊天自动使用',
    allowInBotChatsHint: '开启后，Bot 会知晓本机已安装的编程助手并优先把复杂编码任务委派给它们（仍遵守 Bot 工具白名单与人工审批）。',
    preferredTool: '优先使用的编程助手',
    preferredToolHint: '本机装有多个编程助手时，引导 Bot 优先选用的工具。',
    preferredAuto: '自动选择（由 Bot 按任务决定）',
    preferredClaude: 'Claude Code (claude_code)',
    preferredCodex: 'Codex CLI (codex_exec)',
    preferredCursor: 'Cursor Agent CLI (cursor_agent)',
    cursorModel: 'Cursor Agent 模型覆盖',
    cursorModelHint: '留空使用环境变量或默认值 composer-2-fast；不能包含空格。',
    cursorModelPlaceholder: 'composer-2-fast',
    cursorModelInvalid: '模型名不能包含空格且不超过 128 字符'
  },
  common: {
    saved: '已保存，立即生效',
    save: '保存',
    undo: '撤销修改',
    unsaved: '有未保存的修改',
    restoreDefault: '恢复默认',
    restoreDefaultAria: '恢复默认：{name}',
    defaultValue: '默认：{value}',
    invalidRange: '请输入 {min}–{max} 之间的整数',
    loading: '正在加载设置…',
    loadFailed: '设置加载失败：{error}',
    retry: '重试',
    refresh: '刷新',
    on: '开',
    off: '关',
    none: '未设置',
    sourceUi: '已在界面保存',
    sourceDefault: '使用默认值',
    sourceEnv: '来自环境变量（尚未在界面保存）',
    effectiveNow: '当前生效：{value}',
    keepSecret: '已保存，留空则保持不变'
  },
  agentLoop: {
    title: '对话默认行为',
    keywords: '默认模式 任务模式 taskmode 技能范围 skill scope 插话 打断 中途发消息 工作中发消息 loop 重复检测 弱模型 强模型 读文件 查看文件',
    desc: '新建对话时的默认做法，以及你在 Agent 还在工作时再发消息会怎样。改动保存后立即生效，无需重启。',
    fields: {
      taskMode: {
        label: '默认任务模式',
        hint: '新对话默认采用的工作方式；在对话输入框里仍可随时切换。'
      },
      skillScope: {
        label: '默认技能范围',
        hint: '新对话默认可以使用哪些技能。'
      },
      interrupt: {
        label: '工作中发来新消息',
        hint: 'Agent 还在处理上一条消息时，你又发了新消息，系统怎么处理。'
      },
      repeatGuard: {
        label: '重复检测',
        hint: '默认只拦住弱模型反复调用同一批工具，或过多地查看、搜索文件。强模型不会因此停下。保存后下一轮生效，不用重启。安全沙箱、审批和敏感路径拒绝保持不变。'
      }
    },
    options: {
      taskMode: {
        auto: { label: '自动', desc: '按需自动选择，可使用全部工具，适合大多数场景。' },
        fast: { label: '极速', desc: '少思考、快回复，适合简单问答。' },
        planner: { label: '规划', desc: '先列出计划再动手，适合步骤较多的任务。' },
        teams: { label: '团队', desc: '把任务拆给多个 Agent 协作完成。' },
        deep_research: { label: '深度研究', desc: '多来源检索并整理结论，耗时更长。' },
        browser: { label: '浏览器', desc: '以浏览网页、操作页面为主。' },
        computer: { label: '电脑操作', desc: '以操作命令行与桌面为主。' },
        dynamic_workflow: { label: '动态工作流', desc: '自动编排并执行多个步骤。' }
      },
      skillScope: {
        full: { label: '全部技能', desc: '每轮都可使用所有已启用的技能。' },
        requested: { label: '仅本轮勾选', desc: '只使用你在输入框里为这一轮勾选的技能，更省上下文。' }
      },
      interrupt: {
        queue: { label: '排队等待', desc: '等当前这一步做完再处理新消息，最稳妥。' },
        steer: { label: '立即转向', desc: '下一步马上按新消息调整方向；已发出的模型请求不会被取消。' },
        disabled: { label: '不接收', desc: 'Agent 工作期间忽略新消息，跑完才能再发。' }
      },
      repeatGuard: {
        weak: { label: '仅弱模型', desc: '默认。本地演示模型和小模型仍会因工具重复或查看次数过多而停下；常见大模型和无法判断的模型不会。' },
        all: { label: '全部模型', desc: '强模型也会因工具重复或查看次数过多而停下。' },
        off: { label: '关闭', desc: '任何模型都不会因此停下。安全限制仍然有效。' }
      }
    }
  },
  promptVariant: {
    title: '系统提示词变体',
    keywords: '提示词 system prompt anthropic5 legacy A/B 回退 文案',
    desc: '选择稳定系统提示词的写法。默认 anthropic5（按 Anthropic 五法则重组）。选 legacy 可回退到旧文案。',
    fields: {
      variant: {
        label: '当前变体',
        hint: '下一轮对话生效，无需重启进程。'
      }
    },
    options: {
      anthropic5: { label: 'anthropic5（默认）' },
      legacy: { label: 'legacy（回退）' }
    },
    effective: '生效值',
    rollbackHint: '回退：在此选择 legacy 并保存。'
  },
  thinkingEffort: {
    title: '思考力度',
    keywords: '思考 推理 力度 thinking effect level reasoning effort 低 中 高',
    desc: '控制下一轮对话让模型思考多深。默认关闭，请求里不带力度，和现在一样。选低、中或高后，下一轮按这个力度思考，不用重启。',
    fields: {
      level: {
        label: '力度',
        hint: '下一轮对话生效。关闭时不向模型要求额外思考力度。'
      }
    },
    options: {
      off: { label: '关闭' },
      low: { label: '低' },
      medium: { label: '中' },
      high: { label: '高' }
    },
    effective: '生效值',
    note: '只影响对话回复。摘要和内部判断仍按原来的方式调用模型。上游若不接受这个力度，请改回关闭。'
  },
  agentLoopEngine: {
    title: 'Agent 运行引擎',
    keywords: '内核 kernel 组装 档位 assembly drain 工具发射 消息堆积 inbox overflow 上限 底层 调度',
    desc: '底层调度参数，普通使用无需改动；改错可能让插话与工具执行的行为变得难以预期。',
    fields: {
      drain: {
        label: '工具启动前接收插话',
        hint: '在工具启动前消费待处理插话，工具仍正常执行。只有明确停止指令或与新要求直接冲突时才取消对应工具，会话继续。'
      },
      kernel: {
        label: '循环内核',
        hint: '决定每一轮如何调度模型与工具。ppeng core 仅用于对照排查问题。'
      },
      assembly: {
        label: '功能档位',
        hint: '内核装配的功能范围，档位越高能力越全、开销越大。',
        ppengDisabled: '使用 ppeng core 内核时此项不生效。'
      },
      inboxCap: {
        label: '消息堆积上限',
        hint: '未处理的消息超过该数量时，把最旧的几条压成一条摘要，避免撑爆上下文。留空或 0 表示不限制。',
        placeholder: '不限制'
      }
    },
    options: {
      kernel: {
        'agent-loop': 'agent-loop（推荐）',
        ppeng: 'ppeng core（对照）'
      },
      assembly: {
        mini: 'mini · 精简',
        normal: 'normal · 标准',
        full: 'full · 完整',
        max: 'max · 全量'
      }
    },
    defaults: {
      kernel: 'agent-loop（推荐）',
      assembly: 'max · 全量',
      inboxCap: '不限制'
    }
  },
  botFinish: {
    title: 'Bot 收尾跟进',
    keywords: '收尾 做完 继续 接着做 进度 停下 等用户 稍后汇报 唤醒 续跑 目标 待办 finish wake',
    desc: 'Bot 准备结束一轮时，运行时检查它是不是真的做完了。说了接着做却停下、能自己决定的事却来问你，会被要求继续；说了稍后汇报却没有安排任何等待，会到点自动回来核对。确实需要你登录、给凭证或确认不可逆操作时不会被打回。',
    fields: {
      followupAttachEnabled: {
        label: '「继续」和进度追问接到未完成的目标上',
        hint: '默认开启。对话里有最近的未完成目标时，「继续」「什么进度了」这类消息会让这一轮接着做该目标，结束时由完成判定把关。目标正在执行时只报告状态。关闭后按普通消息处理。'
      },
      followupWindowHours: {
        label: '多久以内的目标可以被接续（小时）',
        hint: '超过这个时间没有动过的目标，不会被一句「继续」接上。'
      },
      finishCheckEnabled: {
        label: '没有目标的对话也检查是否提前停下',
        hint: '默认开启。只有回复里出现「接下来我会…」「要不要我继续」这类说法，或这一轮自己写的待办还没做完时，才多一次模型判断。判断失败时照常结束。'
      },
      maxContinuations: {
        label: '一轮最多被要求继续几次',
        hint: '被要求继续后没有新的工具调用也会直接结束，不会空转。'
      },
      deliveryReviewEnabled: { label: '按交付条件审查目标', hint: '逐项核对证据，提示重复检查并估算下一步成本。关闭后恢复原审查方式。' },
      wakeEnabled: {
        label: '说了稍后汇报就自动回来核对',
        hint: '默认开启。Bot 说等任务跑完再汇报、却没有后台任务、定时任务或等待在跟进时，运行时登记一次到期唤醒。你在到期前发了新消息，这次唤醒作废。'
      },
      wakeDelayMinutes: {
        label: '第一次回来核对前等多久（分钟）',
        hint: '之后每次间隔翻倍。'
      },
      maxWakes: {
        label: '同一件事最多回来核对几次',
        hint: '到上限后不再自动核对，Bot 会告诉你怎么再问结果。'
      }
    }
  },
  gitCheckpoints: {
    title: '工具步骤 Git 检查点',
    keywords: 'git 检查点 快照 回退 工具步骤 隐藏引用 shadow agent-loop 还原',
    desc: '每完成一步工具调用，宿主可以在 agent-loop 之外的隐藏 Git 引用里保存一份影子快照。默认关闭。保存后下一次运行立即生效。',
    fields: {
      enabled: {
        label: '每个工具步骤后保存 Git 检查点',
        hint: '默认关闭。快照写在 agent-loop 之外的隐藏 Git 引用里，保存后下一次运行生效。'
      },
      capturePreRewindSnapshot: {
        label: '回退前先保存一份安全快照',
        hint: '开启检查点时默认打开。还原文件之前，先把当前工作区记在 agent-loop 之外的隐藏 Git 引用里。下一次运行生效。'
      },
      maxCheckpointsPerSession: {
        label: '每个会话保留的快照数',
        hint: '超出后先丢掉最旧的快照。快照留在 agent-loop 之外的隐藏 Git 引用里，新的上限下一次运行生效。'
      }
    }
  },
  contextGraph: {
    title: 'Bot 上下文图谱',
    keywords: 'context graph 上下文图谱 图谱 bot 记忆 召回 工具输出 瘦身 裁剪 群聊 分叉 子代理 CONTEXT_GRAPH_URL',
    desc: '把 Bot 会话接入外部 Context Graph 服务：大工具输出在裁剪前先入图，Bot 每轮按需召回，群聊和子代理分叉共用一张图。需要配置 CONTEXT_GRAPH_URL。所有调用失败都不影响对话，从未入图的会话不会发请求。保存后立即生效。',
    fields: {
      enabled: {
        label: '启用上下文图谱',
        hint: '默认开启。关掉后不再发出任何 Context Graph 请求，压缩期的那次也不发。'
      },
      botPruneIngest: {
        label: '裁剪前把工具输出存入图谱',
        hint: 'Bot 对话里过大的工具结果被裁剪前，先在后台送进图谱。裁剪不会等图谱服务。'
      },
      botTurnRecall: {
        label: 'Bot 每轮从图谱召回',
        hint: '只对已经入过图的 Bot 会话生效。按当轮问题编译一段简短状态，放进用户侧记忆附录，不进系统提示。'
      },
      botRoomSync: {
        label: '同步群聊摘要',
        hint: '群聊滚动摘要和关键决定写进共享的群图谱，群成员 Bot 被唤醒时附上一段简短的图谱状态。'
      },
      botForkSync: {
        label: '子代理分叉共用图谱',
        hint: '分叉出的子代理继承父会话的图谱，完成后把工具轨迹汇合回去。'
      },
      turnRecallMaxChars: {
        label: '每轮召回长度（字符）',
        hint: '每轮加入的图谱状态上限。短一点省上下文，长一点保留更多细节。'
      },
      timeoutMs: {
        label: '请求超时（毫秒）',
        hint: '单次 Context Graph 请求超过这个时间就跳过，对话照常继续。'
      }
    },
    connection: {
      unknown: '还没拿到连接状态，可以点「检查连接」探测一下。',
      notConfigured: '未设置 CONTEXT_GRAPH_URL，上下文图谱不会工作。',
      configured: '已设置 CONTEXT_GRAPH_URL。',
      configuredWithHost: '已设置 CONTEXT_GRAPH_URL：{host}'
    },
    health: {
      check: '检查连接',
      reachable: '上下文图谱可以连通（{latency} 毫秒）。',
      unreachable: '上下文图谱连不上：{error}',
      notConfigured: '未设置 CONTEXT_GRAPH_URL，无需检查。'
    }
  },
  eakb: {
    title: '企业知识库（EAKB）',
    keywords: 'eakb 企业知识库 知识提案 knowledge pr l0 l1 l2 蒸馏 EAKB_BASE_URL 语料库 权威',
    desc: '连接外部企业知识库（enterprise-agentic-kb）服务，用于接收上下文图蒸馏出的知识提案、执行 L0/L1/L2 分级治理与混合检索。服务地址与默认语料库保存在本机配置；密钥仅走环境变量或密钥库，永不在界面回显。',
    fields: {
      enabled: {
        label: '启用企业知识库连接',
        hint: '关闭后不会发起任何知识提案提交、评审或检索请求，已有配置会保留。'
      },
      baseUrl: {
        label: 'EAKB 服务地址',
        hint: '填写 http:// 或 https:// 地址（不含查询参数或账密）；留空时回退环境变量 EAKB_BASE_URL。',
        placeholder: 'http://127.0.0.1:8080'
      },
      defaultCorpusId: {
        label: '默认语料库 ID',
        hint: '从上下文图蒸馏知识提案时未显式指定语料库，将默认写入此语料库。',
        placeholder: 'corp-main'
      },
      defaultAuthorityTier: {
        label: '默认提案权限层级',
        hint: '新提交的知识提案默认使用此层级；L0 权威定稿不可由 Agent 直接写入。'
      },
      timeoutMs: {
        label: '请求超时（毫秒）',
        hint: '单次 EAKB HTTP 请求超过此时间将失败返回，不阻塞主对话。'
      },
      autoDistillOnResolve: {
        label: '已解决论坛话题自动蒸馏',
        hint: '开启后，把 BBS 论坛话题标记为「已解决」时会自动导出活跃知识包（或回退频道事实）提交为知识提案，并向频道回写提案回执。'
      }
    },
    tiers: {
      l1_verified_agent: 'L1 已验证 Agent（l1_verified_agent）',
      l2_agent_draft: 'L2 Agent 草稿（l2_agent_draft）'
    },
    validation: {
      invalidBaseUrl: '请输入合法的 http:// 或 https:// 地址，不要包含用户名、密码、查询参数或锚点。'
    },
    connection: {
      unknown: '尚未探测连接状态，可点击「探测服务」检查连通性。',
      notConfigured: '未配置 EAKB 服务地址（界面与环境变量均为空）。',
      configured: '已配置 EAKB 服务地址。',
      configuredWithHost: '已配置 EAKB 服务地址：{host}'
    },
    health: {
      check: '探测服务',
      reachable: '企业知识库已连通（{latency} ms，状态：{status}）。',
      unreachable: '企业知识库不可达：{error}',
      notConfigured: '未配置 EAKB 服务地址，无法探测。'
    },
    saved: '企业知识库配置已保存并立即生效。'
  },
  sessionRecap: {
    title: '会话回顾',
    keywords: '回顾 recap 离开 回来 摘要 进度 做到哪 会话末尾 开关',
    desc: '输入框上方可以出现一行回顾，由模型根据最近几轮写成，说明刚刚做到哪了。只给你看，不会发给助手。可以整段关掉，也可以只关掉离开后再回来时自动出现。',
    fields: {
      active: {
        label: '启用会话回顾',
        hint: '默认开启。关掉后不再出现回顾，也不会再让模型写这一行。/recap 和 /回顾会当作普通消息发出。'
      },
      enabled: {
        label: '离开后再回来时自动回顾',
        hint: '默认开启。会话至少进行三轮，且同一段进展不会连着回顾两次。正在打字或助手还在回复时不会打断。整段回顾关掉时，这里的选择先留着。'
      }
    }
  },
  inputSuggestion: {
    title: '下一句建议',
    keywords: '输入建议 ghost text Tab 补全 下一句 淡色 输入框 bot',
    desc: 'Bot 回复结束后，在空的输入框里用淡色字猜你下一句可能想发的话。Tab 采纳，Esc 取消。关闭后不再生成。',
    fields: {
      enabled: {
        label: '回复结束后建议下一句',
        hint: '默认开启。只在 Bot 对话、输入框为空且正在输入时显示，不占用你已经打的字。'
      }
    }
  },
  compact: {
    title: '上下文压缩',
    keywords: '压缩 上下文太长 窗口太满 超长 省 token 费用 成本 工具结果 折叠 占位 compact micro',
    desc: '长对话里，模型已经读过的工具输出会被折叠成一行占位，节省上下文窗口；完整原文始终保留在会话记录中。',
    fields: {
      policy: {
        label: '何时折叠已读的工具输出',
        hint: '折叠只影响送给模型的内容，不会删除记录。'
      },
      keepRecent: {
        label: '保留最近几条完整输出',
        hint: '「保留最近几条」策略下，最近这些工具输出保持完整，更早的长输出被折叠。'
      }
    },
    options: {
      policy: {
        keep_recent: { label: '保留最近几条', desc: '默认做法：只折叠较早的长工具输出，最近几条完整保留。' },
        after_text_assistant: { label: '助手写出正文后折叠', desc: '等助手给出正文回复后再折叠，连续调用工具期间仍保留原文。' },
        after_any_assistant: { label: '下一轮立即折叠', desc: '助手一回复就折叠上一轮的工具输出，最省上下文。' }
      }
    },
    globalOff: '压缩功能当前被系统整体关闭，下面的设置暂不生效。'
  },
  goal: {
    title: '目标（Goal）',
    keywords: '目标 goal 完成判定 门禁 做完了没 自动继续 最大轮数 尝试次数',
    desc: '让 Agent 带着明确的完成条件工作，由系统判断「做完了没」，没做完会继续尝试。',
    fields: {
      enabled: {
        label: '启用目标功能',
        hint: '关闭后，会话里设置的完成条件不再生效。'
      },
      maxTurns: {
        label: '默认最多尝试轮数',
        hint: '0 表示不限。填正数后，一个目标自动继续这么多轮仍未完成就停下。',
      }
    }
  },
  goalVerify: {
    title: '目标：自动校验方式',
    keywords: '校验 验证 verify http 请求 网址 网络访问 goal',
    desc: '目标可以让系统自己去验证结果是否达成，这里控制允许使用哪些验证手段。',
    fields: {
      http: {
        label: '允许通过 HTTP 请求校验',
        hint: '开启后 Agent 可访问你指定的网址来判断目标是否达成，会产生对外网络请求。'
      }
    }
  },
  sandbox: {
    title: '命令沙箱',
    keywords: '沙箱 sandbox bash 隔离 安全 无隔离 direct bwrap seatbelt 容器 命令执行 权限 密钥保护',
    desc: '这里保存的隔离方式会约束后续命令，包括 ssh。直接执行不套系统沙箱。系统级隔离，或自动且没另外指定时，命令仍走系统沙箱，对话里会写明原因。系统沙箱仍然不能读密钥目录。',
    fields: {
      mode: {
        label: '隔离方式',
        hint: '保存后立即约束后续 shell。'
      }
    },
    options: {
      mode: {
        auto: { label: '自动', desc: 'Agent 可以自选。没指定时用本机最强隔离，命令仍可能走系统沙箱，不会为了 ssh 改成直接执行。' },
        os: { label: '系统级隔离', desc: 'macOS 使用 seatbelt、Linux 使用 bwrap，禁止命令读取 ~/.ssh 等密钥目录。保存后单次命令不能改成直接执行，对话里会说明原因。' },
        direct: { label: '直接执行（无隔离）', desc: '不套系统沙箱，只做环境变量脱敏。ssh 客户端按这个方式运行。' },
        container: { label: '容器（暂未开放）', desc: '还没有做。保存后命令不会运行，也不会改成直接执行或系统沙箱。' },
        'cloudflare-computer': { label: 'Cloudflare 远程沙箱（需先配置）', desc: '命令发到已接通的远程电脑。没接通则不运行，不会拉回本机。' }
      }
    },
    risk: {
      direct: '无隔离表示命令可以读写本服务能访问的所有文件，包括密钥目录。这是已保存的隔离方式，后续 shell 会按它执行。',
      container: '容器隔离还没有做。保存后命令不会运行，也不会改成无隔离或系统沙箱。'
    }
  },
  sandboxCloudflare: {
    title: '沙箱 · Cloudflare 连接',
    keywords: 'cloudflare 远程沙箱 endpoint 令牌 token workspace 工作区 账号 account 超时 密钥库',
    desc: '远程电脑的连接信息。隔离方式为自动时，Agent 在某次命令选择远程才会用到；隔离方式保存为远程沙箱时，命令发到这里。没接通则命令不运行，不会拉回本机。令牌不保存在这里，请放进密钥库。',
    fields: {
      endpoint: { label: '服务地址', hint: 'Cloudflare Computer 部署后的访问地址。' },
      workspace: { label: '工作区名称', hint: '远程沙箱里使用的工作区，只能含字母、数字、点、下划线和连字符。' },
      account: { label: '账号 ID', hint: '可选，Cloudflare 账号 ID。' },
      timeout: { label: '单次命令超时（毫秒）', hint: '命令超过该时间会被终止。' },
      backend: { label: '执行后端', hint: '不指定时由远程服务自行选择。' },
      tokenName: { label: '令牌的密钥名', hint: '访问令牌在密钥库中的名称，留空则使用默认名称。' }
    },
    options: {
      backend: {
        none: '不指定',
        'worker-shell': 'worker-shell',
        'container-shell': 'container-shell'
      }
    },
    token: {
      found: '令牌已就绪（来源：{source}）。',
      missing: '尚未找到令牌：请通过密钥库保存（PUT /api/secrets/{name}），或设置同名环境变量。'
    }
  },
  skills: {
    title: '技能加载方式',
    keywords: '技能 skill 路由 披露 load_skill 提示词 清单 shortlist lazy full 上下文',
    desc: '技能很多时，决定每轮把多少技能的名称与简介放进提示词；技能正文始终按需加载。',
    fields: {
      disclosure: {
        label: '技能清单怎么给模型看',
        hint: '影响上下文占用与技能被发现的概率。'
      }
    },
    options: {
      disclosure: {
        shortlist: { label: '按相关度挑选', desc: '默认。每轮只列出与你的消息最相关的几个技能；需要别的技能时 Agent 会自己搜索。' },
        lazy: { label: '按需搜索', desc: '不列清单，Agent 需要时先搜索再加载。最省上下文，但可能漏用技能。' },
        full: { label: '全部列出', desc: '列出所有技能的名称与简介。最全，但最占上下文。' }
      }
    }
  },
  dynTools: {
    title: '动态工具',
    keywords: '动态工具 dynamic tools 可选工具组 optional 自定义工具 保存工具 复用 提升 实验',
    desc: '允许 Agent 在对话中创建、保存并复用自己的小工具。实验性功能，默认关闭。',
    fields: {
      enabled: { label: '启用动态工具', hint: '关闭时下面的选项都不生效。' },
      allowSave: { label: '允许保存为可复用工具', hint: 'Agent 可以把临时写的工具保存下来，之后的对话还能用。' },
      allowPropose: { label: '允许提出新工具建议', hint: 'Agent 发现重复操作时，可以提议把它做成工具。' },
      allowPromote: { label: '允许提升为项目级工具', hint: '提升后项目里所有会话都能使用该工具，改动影响范围更大。' },
      hydrateTopK: { label: '每轮预载工具数', hint: '每轮最多把多少个最相关的动态工具提前交给模型。' },
      unusedTurns: { label: '多少轮未使用后建议退役', hint: '长期没被用到的工具会被建议清理。' }
    },
    tuning: {
      title: '调优参数',
      desc: '一般无需修改。'
    },
    session: {
      title: '当前会话的动态工具',
      desc: '查看并管理当前选中会话里的动态工具。',
      noSession: '先在「对话」里选中一个会话，这里才会列出它的动态工具。',
      empty: '这个会话还没有动态工具。',
      status: '状态：{status} · 范围：{scope}',
      retire: '退役',
      promoteLong: '提升到长期',
      promoteProject: '提升到项目',
      promotePending: '已提交提升申请，等待审批。'
    }
  },
  discovery: {
    title: '外部服务发现',
    keywords: '能力发现 discovery 探查 白名单 tailscale 主动扫描 局域网 网络扫描 端口 设备',
    desc: '让 Agent 发现网络里可用的外部能力（例如 Tailscale 设备上的服务）。总开关默认开启；读取设备列表和主动扫描仍默认关闭。',
    fields: {
      enabled: { label: '启用外部服务发现', hint: '仅控制外部服务发现，默认开启；不控制本地工具搜索或全量提供方式。' },
      tailscale: { label: '读取 Tailscale 设备列表', hint: '从本机 Tailscale 获取设备，用于发现可用服务。' },
      activeScan: { label: '允许主动扫描', hint: '主动向白名单内的主机和端口发探测请求。' },
      hosts: { label: '允许探查的主机', hint: '用逗号分隔，如 api.example.com。' },
      cidrs: { label: '允许探查的网段', hint: '用逗号分隔，如 100.64.0.0/10, 10.0.0.0/8。' }
    },
    allowlist: {
      title: '探查白名单',
      desc: '探查只会针对这里列出的主机与网段。'
    },
    risk: {
      activeScan: '主动扫描会向网络里的主机和端口发送探测请求，可能触发安全告警，只应在你有权扫描的网络中开启。'
    },
    probe: '立即探测 Tailscale',
    probeDone: '探测完成：发现 {count} 个，来源 {source}'
  },
  userVault: {
    title: '用户保险库（填表引用）',
    keywords: '保险库 vault 密码 登录 银行卡 联系人 填表 uvref 引用',
    desc: '保存登录、银行卡、联系人，让助手按引用在浏览器里填表。这不是连接器密钥库：连接器密钥走「密钥」，这里只给表单填写用。',
    enabled: '允许助手使用保险库',
    hint: '开启后助手可列出条目并通过 vault_fill 填写浏览器表单；每次填写需你批准，且需要先开启浏览器工具。助手只看到 uvref 引用，看不到密码和卡号。',
    kind: '类型',
    kinds: { login: '登录', card: '银行卡', contact: '联系人' },
    fields: {
      label: '名称', hint: '备注', username: '用户名', sites: '站点（空格或逗号分隔）', password: '密码（只写入）',
      holderName: '持卡人', expiry: '有效期', number: '卡号（只写入）', cvv: 'CVV（只写入）',
      fullName: '姓名', email: '邮箱', phone: '电话', address: '地址'
    },
    add: '添加条目',
    delete: '删除',
    pickToFill: '选择并填表',
    pickHint: '把下面这句发给助手，它会用这些引用填写当前浏览器页面里的表单。',
    fillInstruction: '请用 vault_fill，把我的保险库条目「{label}」填到当前浏览器表单里。引用：{refs}',
    copy: '复制',
    copied: '已复制'
  },
  connectors: {
    title: '连接器授权',
    keywords: '连接器 connector 授权 grant 插件 领域 密钥 保险库 needsAuth needsGrant',
    desc: '每个连接器会显示还缺密钥引用、可以授权，或已经授权。授权只保存密钥库里的名字，密钥值不会进入模型。',
    empty: '当前没有可授权的连接器。',
    granted: '已授权',
    notGranted: '未授权',
    loadFailed: '无法读取连接器',
    stateMachine: '授权状态',
    states: {
      needsAuth: '需要密钥引用',
      needsGrant: '可以授权',
      granted: '已授权'
    },
    secretRef: '密钥库名称',
    credRef: '凭据引用',
    vaultName: '密钥库名称',
    grant: '授权',
    revoke: '撤销',
    grantFailed: '无法授权。请选择密钥库里的名称，不要填写密钥本身。',
    revokeFailed: '无法撤销这个连接器'
  },
  langfuse: {
    title: 'Langfuse 追踪',
    keywords: '追踪 trace langfuse 可观测 observability 监控 日志 调用链 用量 费用 排查',
    desc: '把每次对话的调用链上报到 Langfuse，方便回看与排查。密钥只写入、不会回显。',
    fields: {
      baseUrl: { label: '服务地址', hint: 'Langfuse 的访问地址，例如 https://cloud.langfuse.com。', placeholder: 'https://cloud.langfuse.com' },
      publicKey: { label: 'Public Key', hint: '在 Langfuse 项目设置里创建。' },
      secretKey: { label: 'Secret Key', hint: '只写入、不回显。' },
      enabled: { label: '启用追踪上报', hint: '开启后新的对话会开始上报；连接信息填好并保存后才会生效。' }
    },
    deliveryScope: '当前进程的上报批次统计；关闭、更换连接或重启后清零，不含测试连接。点击刷新读取最新状态。',
    deliveryCounts: '尝试 {attempted} · 成功 {succeeded} · 失败 {failed} · 发送中 {inFlight}',
    deliveryLastSuccess: '最近成功：{time}',
    deliveryLastFailure: '最近失败：{time} · {reason}',
    deliveryNone: '暂无',
    deliveryRefresh: '刷新上报状态',
    deliveryHttp: '服务返回 HTTP {status}',
    deliveryNetwork: '无法连接追踪服务',
    deliveryTimeout: '上报超过五秒未完成',
    deliveryInvalidResponse: '服务未返回有效确认',
    deliveryRejected: '服务拒绝了部分上报内容',
    probe: '测试连接',
    probeOk: '连接成功。',
    probeFail: '连接失败，请检查地址与密钥。',
    configured: '已配置连接信息。',
    unconfigured: '尚未配置连接信息。'
  },
  jev: {
    enabledLabel: '启用评估',
    stateOff: '已关闭，不调用评估模型',
    stateNeedsConnection: '已开启，等待配置连接',
    stateNoPoints: '已开启，尚未选择评估环节',
    stateActive: '已接入评估',
    title: 'Jev 评估',
    keywords: '评估 eval jev 判官 第二意见 目标门 工具闸 切入点 审查 评审模型',
    desc: '接入独立的评估模型（Jev），在关键环节（判断目标是否完成、审查危险命令等）给出第二意见。',
    connection: {
      title: '连接',
      desc: '先填好并保存评估模型的连接信息，才能选择启用哪些环节。'
    },
    fields: {
      baseUrl: { label: '服务地址', hint: '评估模型的接口地址。', placeholder: 'https://jev.example.com/v1' },
      apiKey: { label: 'API Key', hint: '只写入、不回显。', placeholder: '输入 API Key' },
      model: { label: '模型名称', hint: '评估时使用的模型。' },
      profile: { label: '启用哪些环节', hint: '按档位一键选择；选「自选」可逐项开关。' }
    },
    probe: '测试连接',
    probeOk: '连接成功。',
    probeFail: '连接失败，请检查地址与密钥。',
    configured: '连接信息已保存，可以选择启用的环节。',
    unconfigured: '尚未配置连接信息。',
    needsEntry: '保存连接信息后才能选择启用的环节。',
    stages: {
      title: '启用的环节',
      desc: '决定评估模型会参与哪些决策。',
      custom: '勾选要参与的环节：',
      preset: '该档位包含的环节（只读，想逐项调整请选「自选」）：',
      empty: '该档位不插入任何环节。',
      active: '当前生效：{points}'
    },
    options: {
      profile: {
        off: '关闭',
        mini: '精简（不插入）',
        normal: '标准（仅目标门）',
        full: '完整（目标门 + 工具闸）',
        max: '全量（目标门 + 工具闸 + 压缩 + 路由）',
        custom: '自选'
      },
      points: {
        goalGate: '目标门：判断目标是否完成',
        toolGate: '工具闸：审查命令与外部 CLI',
        compact: '压缩：截断过长且成功的工具输出',
        route: '路由：判断还要工具、已完成还是重试',
        contextSelect: '上下文筛选：压缩前挑选早期片段',
        toolSelect: '工具筛选：传统接入点；本地对话由工具提供方式决定，不再二次缩减',
        skillSelect: '技能筛选：在候选技能里再过滤',
        sagaGate: 'Saga 门：仅提供辅助，勾选后主循环不会询问',
        memorySelect: '记忆筛选：注入前按相关性过滤',
        recoveryChoice: '恢复选择：在恢复动作中挑选',
        preTurn: '回合前判断：目标已达成时跳过本轮',
        ptcDecide: 'PTC 决策：脚本里的语义分支'
      }
    }
  },
  deliveryQuietHours: {
    title: '静默时段',
    keywords: '静默 免打扰 安静时段 quiet hours 外发 暂缓 夜间 不立刻发送',
    desc: '开启后，在你设定的本地时段里，发给别人的内容先暂存，时段结束后再发出。关闭时，或在时段之外，仍会立即发送。',
    fields: {
      enabled: {
        label: '启用静默时段',
        hint: '关闭后，已批准的外发会立即发送。'
      },
      startHour: {
        label: '开始小时',
        hint: '按所选时区的整点，0 到 23。从这一小时开始暂存，不含结束的那一小时。'
      },
      endHour: {
        label: '结束小时',
        hint: '结束小时早于开始小时时，时段跨过午夜。两者相同则没有静默窗口。'
      },
      timezone: {
        label: '时区',
        hint: 'IANA 时区名，例如 Asia/Shanghai。',
        invalid: '请填写时区'
      }
    }
  },
  eventLog: {
    title: '事件日志（EventLog / Saga）',
    keywords: '事件日志 saga eventlog 审计 记录 回放 轨迹 追溯 audit',
    desc: '记录每个会话里发生的关键事件，便于审计、排查和回放。',
    fields: {
      enabled: {
        label: '记录会话事件日志',
        hint: '关闭后，新的事件不再写入日志，已有记录保留。'
      }
    }
  },
  durable: {
    title: '持久执行与原子回滚（Durable）',
    keywords: 'durable 持久执行 原子回滚 断点续跑 checkpoint savepoint git shadow saga reconcile 崩溃恢复',
    desc: '控制单工具落盘、工作区原子回滚、进程重启恢复策略与熔断上限。保存后立即生效，无需重启。',
    fields: {
      mode: {
        label: '持久执行模式',
        hint: '控制工具调用的意图先写、崩溃续跑与工作区物理快照能力。'
      },
      workspaceBackend: {
        label: '工作区快照后端',
        hint: '自动模式优先使用独立索引 Git Shadow，非 Git 目录回退到 CAS 文件日志。'
      },
      chatRestartPolicy: {
        label: '重启后恢复策略',
        hint: '进程意外重启后，对未完成普通对话的默认处理方式。'
      },
      waveRollbackPolicy: {
        label: '工具报错回滚策略',
        hint: '默认普通工具报错不自动回滚，保留现场便于 Agent 观察和修复。'
      },
      isolateLongTasks: {
        label: '长任务隔离副本',
        hint: '为长时间自主任务启用 APFS CoW / Git Worktree 隔离工作区副本。'
      },
      restartLimit: {
        label: '最大崩溃重启次数',
        hint: '同一运行连续崩溃达到上限后触发熔断，避免无限重启循环。'
      },
      savepointTimeoutMs: {
        label: '快照超时上限（毫秒）',
        hint: '单次工作区 Savepoint 超出该预算后自动降级，避免拖慢主循环。'
      }
    },
    options: {
      mode: {
        atomic_workspace: '完整模式（日志 + 工作区原子回滚）',
        journal_only: '仅控制面日志（不建工作区快照）',
        off: '关闭'
      },
      workspaceBackend: {
        auto: '自动选择',
        git_shadow: 'Git Shadow 独立索引',
        cow: 'APFS CoW / Worktree 副本',
        cas_file: 'CAS 文件日志'
      },
      chatRestartPolicy: {
        auto_resume: '自动续跑',
        park_resumable: '挂起等待人工继续',
        legacy_fail: '标记为中断失败'
      },
      waveRollbackPolicy: {
        abort_or_tx_only: '仅在取消/事务失败时回滚',
        on_tool_error: '工具报错即自动回滚'
      }
    }
  },
  registeredMachines: {
    "title": "已注册的机器",
    "keywords": "机器 桌面 代理 手机 设备 本地 注册 连接 ssh",
    "description": "管理用于 Agent 连接的个人已注册机器。",
    "registerNew": "注册新机器",
    "machineIdPlaceholder": "机器 ID",
    "labelPlaceholder": "机器标签",
    "kindDesktop": "桌面（Agent）",
    "kindPhone": "手机（Device Local）",
    "kindOther": "其他（仅 SSH）",
    "register": "注册",
    "registering": "正在注册...",
    "listTitle": "已注册的机器",
    "noMachines": "还没有已注册的机器。",
    "attachHint": "通过以下方式连接",
    "refresh": "刷新",
    "unregister": "取消注册",
    "registered": "机器已成功注册。",
    "unregistered": "机器已成功取消注册。",
    error: {
      required: '机器 ID 和标签为必填项。'
    }
  }
};
