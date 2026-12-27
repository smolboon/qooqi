import { ServiceMap } from "effect";

export interface MateReactorShape {
  readonly ready: true;
}

export class MateReactor extends ServiceMap.Service<MateReactor, MateReactorShape>()(
  "qooqi/mates/Services/MateReactor",
) {}
