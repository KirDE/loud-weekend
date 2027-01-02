/** Sessions once used the zone of the server in Berlin, and version 7 of Prisma stored a time with zone without its
 * offset (#1524). The column of such a proof is one or two hours early. */
const storedDelays = [0, 3_600_000, 7_200_000];

/** Whether the column belongs to the exact time in the proposal. Only the proposal has it, under the content hash. */
export const isStoredObservation = (column: Date, observedAt: string) =>
  storedDelays.includes(Date.parse(observedAt) - column.getTime());
