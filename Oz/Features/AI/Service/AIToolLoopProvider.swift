import Foundation

/// A route that can call tools: it re-streams the turn until the model stops or a cap ends it.
struct AIToolLoopProvider: AIProvider {
    private let base: any AIProvider
    private let tools: [AITool]
    private let invoke: @Sendable (AIToolCall) async -> AIToolResult

    /// A model that keeps calling has stopped answering; this many rounds is where the turn fails.
    private let maxRounds: Int?
    static let maxResultBytes = 32_768
    /// Results bypass `boundedContext`, so the turn carries its own ceiling for what they add.
    static let maxTurnResultBytes = 524_288
    /// Each round resends the whole turn, so with no round cap its growth has to end somewhere.
    static let maxTurnHistoryBytes = 2_097_152

    private static let maxConcurrentCalls = 6
    private static let serialFileTools: Set<String> = Set(
        ["write_file", "edit_file", "create_directory", "move_path", "trash_path", "restore_file"]
            .map { AIFileTools.prefix + $0 })

    private static let budgetExhaustedMessage =
        "This turn's tool output budget is used up. Stop calling tools and answer with what you have so far."

    init(
        base: any AIProvider, tools: [AITool], maxRounds: Int?,
        invoke: @escaping @Sendable (AIToolCall) async -> AIToolResult
    ) {
        self.base = base
        self.tools = tools
        self.maxRounds = maxRounds
        self.invoke = invoke
    }

    func stream(_ request: AIRequest) -> AIProviderStream {
        AIProviderStream { continuation in
            let task = Task.detached {
                do {
                    try await run(request, into: continuation)
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func run(
        _ request: AIRequest, into continuation: AIProviderStream.Continuation
    ) async throws {
        var messages = request.messages
        var spent = 0
        var carried = 0
        var rounds = 0
        var budgetExhausted = false
        while maxRounds.map({ rounds < $0 }) ?? (carried < Self.maxTurnHistoryBytes) {
            rounds += 1
            let round = try await streamRound(
                request.continuing(with: messages, tools: tools), into: continuation)
            guard !round.calls.isEmpty else {
                continuation.yield(.finished)
                return
            }
            if budgetExhausted {
                throw AIProviderError.responseFailed("Stopped because this turn's tool output budget is used up.")
            }
            messages.append(
                AIMessage(role: .assistant, text: round.text, toolCalls: round.calls))
            carried += round.text.utf8.count + round.calls.reduce(0) { $0 + $1.arguments.utf8.count }
            let resolved: [(call: AIToolCall, tool: AITool)] = try round.calls.map { call in
                guard let tool = tools.first(where: { $0.name == call.name }) else {
                    throw AIProviderError.responseFailed("The model requested a tool that was not offered.")
                }
                return (call, tool)
            }
            var index = 0
            while index < resolved.count {
                try Task.checkCancellation()
                let entry = resolved[index]
                if spent >= Self.maxTurnResultBytes {
                    continuation.yield(
                        .toolCall(
                            id: entry.call.id, origin: entry.tool.origin,
                            title: AIFileTools.activity(name: entry.call.name, arguments: entry.call.arguments)
                                ?? entry.tool.title))
                    let result = AIToolResult.failure(entry.call.id, Self.budgetExhaustedMessage)
                    continuation.yield(.toolResult(id: entry.call.id, isError: true))
                    carried += result.content.utf8.count
                    messages.append(AIMessage(role: .tool, text: "", toolResult: result))
                    index += 1
                    continue
                }
                let batchEnd: Int
                if Self.serialFileTools.contains(entry.call.name) {
                    batchEnd = index + 1
                } else {
                    let remaining = Self.maxTurnResultBytes - spent
                    let slots = max(1, (remaining + Self.maxResultBytes - 1) / Self.maxResultBytes)
                    let limit = min(resolved.count, index + min(Self.maxConcurrentCalls, slots))
                    var end = index + 1
                    while end < limit, !Self.serialFileTools.contains(resolved[end].call.name) {
                        end += 1
                    }
                    batchEnd = end
                }
                let batch = resolved[index..<batchEnd]
                for item in batch {
                    continuation.yield(
                        .toolCall(
                            id: item.call.id, origin: item.tool.origin,
                            title: AIFileTools.activity(name: item.call.name, arguments: item.call.arguments)
                                ?? item.tool.title))
                }
                let rawResults: [AIToolResult]
                if batch.count == 1 {
                    rawResults = [await invoke(entry.call)]
                } else {
                    let calls = batch.map(\.call)
                    rawResults = await withTaskGroup(of: (Int, AIToolResult).self) { group in
                        for (offset, call) in calls.enumerated() {
                            group.addTask { [invoke] in (offset, await invoke(call)) }
                        }
                        var ordered = Array<AIToolResult?>(repeating: nil, count: calls.count)
                        for await (offset, result) in group {
                            ordered[offset] = result
                        }
                        return ordered.compactMap { $0 }
                    }
                }
                try Task.checkCancellation()
                for raw in rawResults {
                    let result = bounded(raw, spent: &spent)
                    continuation.yield(.toolResult(id: result.callID, isError: result.isError))
                    carried += result.content.utf8.count
                    messages.append(AIMessage(role: .tool, text: "", toolResult: result))
                }
                index = batchEnd
            }
            if spent >= Self.maxTurnResultBytes {
                budgetExhausted = true
            }
        }
        if budgetExhausted {
            let round = try await streamRound(
                request.continuing(with: messages, tools: tools), into: continuation)
            guard !round.calls.isEmpty else {
                continuation.yield(.finished)
                return
            }
            throw AIProviderError.responseFailed("Stopped because this turn's tool output budget is used up.")
        }
        throw AIProviderError.responseFailed("Stopped after \(rounds) rounds of tool calls.")
    }

    /// One pass over the base route: text flows straight to the transcript, calls are collected.
    private func streamRound(
        _ request: AIRequest, into continuation: AIProviderStream.Continuation
    ) async throws -> (text: String, calls: [AIToolCall]) {
        var text = ""
        var calls: [AIToolCall] = []
        for try await event in base.stream(request) {
            try Task.checkCancellation()
            switch event {
            case .text(let delta):
                text += delta
                continuation.yield(event)
            case .toolCallRequested(let call):
                calls.append(call)
            // `.finished` is the loop's to send, once the model has stopped asking for tools.
            case .finished:
                break
            default:
                continuation.yield(event)
            }
        }
        return (text, calls)
    }

    private func bounded(_ result: AIToolResult, spent: inout Int) -> AIToolResult {
        guard spent < Self.maxTurnResultBytes else {
            return .failure(result.callID, Self.budgetExhaustedMessage)
        }
        let allowance = min(Self.maxResultBytes, Self.maxTurnResultBytes - spent)
        let utf8 = result.content.utf8
        spent += min(utf8.count, allowance)
        let exhausted = spent >= Self.maxTurnResultBytes
        let truncated = utf8.count > allowance
        guard truncated || exhausted else { return result }
        // A cut can land mid-scalar; `String(decoding:)` turns the remainder into a replacement.
        let body = truncated
            ? String(decoding: Array(utf8.prefix(allowance)), as: UTF8.self) + "\n…truncated."
            : result.content
        let content = exhausted ? body + "\n" + Self.budgetExhaustedMessage : body
        return AIToolResult(callID: result.callID, content: content, isError: result.isError)
    }
}
