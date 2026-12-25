// 仅接收提示词文本。复杂正则可由主线程超时终止，不影响生图轮询。
export type ReplacementRule = { find: string; replacement: string; regex: boolean };
export type ReplacementResult = { prompts: string[]; error?: string };

self.onmessage = ({ data }: MessageEvent<{ prompts: string[]; rules: ReplacementRule[] }>) => {
  const { prompts, rules } = data;
  let ruleIndex = 0;
  try {
    const compiled = rules.map((rule, index) => {
      ruleIndex = index;
      return { ...rule, pattern: rule.regex ? new RegExp(rule.find, "gu") : null };
    });
    const outputs = prompts.map((prompt) => {
      let value = prompt;
      for (const [index, rule] of compiled.entries()) {
        ruleIndex = index;
        value = rule.pattern
          ? value.replace(rule.pattern, rule.replacement)
          : value.replaceAll(rule.find, () => rule.replacement);
        if (value.length > Math.max(100_000, prompt.length * 10)) {
          throw new RangeError();
        }
      }
      return value;
    });
    self.postMessage({ prompts: outputs });
  } catch (error) {
    const reason = error instanceof SyntaxError ? "正则表达式无效" : "替换结果过长，请缩小匹配范围";
    self.postMessage({ prompts: [], error: "规则 " + (ruleIndex + 1) + " 的" + reason });
  }
};
