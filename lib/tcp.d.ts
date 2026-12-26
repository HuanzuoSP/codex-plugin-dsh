export declare function validateTcp(host: string, port: number, dir: string | undefined, listener?: boolean): void;
export declare function tcpEndpoint(address: string): {
    host: string;
    port: number;
};
