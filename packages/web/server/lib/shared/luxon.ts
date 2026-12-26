// Study, tsn only: a static import, because tsn cannot load JavaScript at run time.
import * as luxon from 'luxon';

export const { DateTime, IANAZone } = luxon;
export type DateTime = import('luxon').DateTime;
