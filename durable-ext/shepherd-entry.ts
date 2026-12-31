// sheperd 引擎打包入口：re-export rules.ts（loadRules/ruleMatches/...）+ StateTracker（rules.ts 未 re-export）
export * from "../../pi-shepherd/shepherd/rules.ts";
export { StateTracker } from "../../pi-shepherd/shepherd/state-tracker.ts";
export type { StateCondition, ResettableRule } from "../../pi-shepherd/shepherd/state-tracker.ts";
