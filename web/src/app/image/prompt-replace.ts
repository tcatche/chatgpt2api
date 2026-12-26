export type ReplacementRule = { find: string; replacement: string; regex: boolean };
export type ReplacementResult = { prompts: string[]; error?: string };

export function applyReplacementRules(prompts: string[], rules: ReplacementRule[]): ReplacementResult {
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
    return { prompts: outputs };
  } catch (error) {
    const reason = error instanceof SyntaxError ? "正则表达式无效" : "替换结果过长，请缩小匹配范围";
    return { prompts: [], error: "规则 " + (ruleIndex + 1) + " 的" + reason };
  }
}
