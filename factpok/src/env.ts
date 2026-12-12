import type { Job } from './job';

export interface Env {
  ANTHROPIC_API_KEY?: string;
  ACCESS_CODE?: string; // (선택) 설정하면 이 코드를 아는 사람만 분석 가능
  MODEL?: string;
  EFFORT?: string;
  WEB_SEARCH?: string; // "0"이면 웹 검색 대조를 끔
  MOCK?: string; // 로컬 화면 시험용: "1"이면 AI를 부르지 않고 가짜 글을 흘려보냄
  SHARE: KVNamespace; // 공유 링크로 내보낸 결과 (SHARE_DAYS 동안 보관)
  SHARE_DAYS?: string;
  JOBS: DurableObjectNamespace<Job>; // 분석 작업 (화면 연결이 끊겨도 서버에서 계속 돈다)
}
