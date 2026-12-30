import { type AxiosInstance, type AxiosStatic } from 'axios';
declare module 'axios' {
    interface AxiosRequestConfig {
        ignoreTlsErrors?: boolean;
        blockPrivateIps?: boolean;
    }
}
declare const client: AxiosInstance & Pick<AxiosStatic, 'isAxiosError' | 'isCancel'>;
export default client;
//# sourceMappingURL=axios.d.ts.map