export declare function bucket(type: string | undefined): string;
interface Stats {
    attempts: number;
    wins: number;
    history: number[];
    brierSum?: number;
    brierCount?: number;
}
export interface Calibrator {
    record(type: string, passed: boolean, predictedProb?: number): Stats;
    rate(type: string): number;
    confidenceFor(type: string): number;
    calibratedProb(type: string, rawProb: number): number;
    brier(type?: string): number | null;
    summary(): Record<string, {
        attempts: number;
        wins: number;
        rate: number;
        confidence: number;
        brier: number | null;
    }>;
    snapshot(): Record<string, Stats>;
}
export declare function makeCalibrator(initial?: Record<string, Partial<Stats>>): Calibrator;
export {};
//# sourceMappingURL=confidence.d.ts.map