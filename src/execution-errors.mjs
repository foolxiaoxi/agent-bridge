// Only deterministic preparation failures may mark an attempt failed without reconciliation.
export class TaskFailure extends Error {}
