import type { IRoutineRepository } from "../../src/domain/repositories/routine/i-routine-repository.ts";

function unused(): Promise<never>
{
  return Promise.reject(new Error("Routines are proved against PostgreSQL, in routines.integration.test.ts"));
}

/** The routines of a test that has none. */
export const noRoutines: IRoutineRepository = {
  save: unused,
  find: unused,
  read: unused,
  pause: unused,
  resume: unused,
  runNow: unused,
  delete: unused,
  recordRun: unused,
};
