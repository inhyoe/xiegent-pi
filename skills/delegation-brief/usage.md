# delegation-brief 쓰는 법

task(묶음·예약 포함), Agent 및 후속 호출 전 [양식](SKILL.md)을 복사한다. 자동 리뷰도 같은 형식이다. 하위 질문에 답하는 task_send만 예외. SubagentWorkflow 대신 tasks를 쓴다.

- 거절되면 오류에 나온 빈칸을 모두 채워 한 번만 다시 보낸다. 내용이 없으면 `없음 - 이유`. TODO·-·…는 빈칸이다.
- 줄 첫머리 `[칸이름]`부터 다음 칸 전까지가 내용이다. 앞 공백·목록·소제목·콜론 가능. 본문 중간, 전각 괄호, 영문 칸은 인식하지 않는다. 다른 `[1]` 등은 내용이다. 수정·후속 양식을 섞지 않는다.
- 비상시만 `XIEGENT_BRIEF_GUARD=off` 또는 `briefGuard: false`. tests/hermetic-env.mjs는 전자를 쓴다.
- 새 칸은 research.md에 근거를 남기고 extensions/xiegent-task/pre-guards.ts와 SKILL.md를 함께 맞춘다.
