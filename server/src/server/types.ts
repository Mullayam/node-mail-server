export type ServiceName = "inbound" | "outbound" | "bounce";

export interface ClosableServer {
	close(callback: () => void): unknown;
}

export interface MailService {
	name: ServiceName;
	start(running: ReadonlySet<ServiceName>): (ClosableServer | null)[];
	stop?(): Promise<void>;
}
