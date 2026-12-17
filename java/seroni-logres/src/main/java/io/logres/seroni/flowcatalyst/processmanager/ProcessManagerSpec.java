package io.logres.seroni.flowcatalyst.processmanager;

import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Strongly-typed Java 25 specification & stateless runtime for a FlowCatalyst Process Manager
 * hosted as a JVM Function (ingestor runner) or HTTP service ({@code
 * docs/contracts/process-managers.md} section 5.3).
 *
 * <p>Validates the state graph at build time, generates a deterministic Mermaid v12-safe {@code
 * stateDiagram-v2}, exports the canonical {@code processManagers[]} entry for {@code
 * META-INF/flowcatalyst/function.json}, and handles incoming {@code DecisionRequest} JSON payloads.
 */
public final class ProcessManagerSpec<S> {

  public static final String FROM_START = "*";
  public static final String FROM_ANY_ACTIVE = "ANY_ACTIVE";

  public enum TerminalOutcome {
    COMPLETED,
    CANCELLED,
    FAILED
  }

  public enum WhenMissing {
    START_IF_MISSING,
    DEFER_IF_MISSING,
    IGNORE_IF_MISSING
  }

  @FunctionalInterface
  public interface EventHandler<S, E> {
    ProcessDecision<S> handle(ProcessDecisionRequest.TypedInstance<S> instance, E event)
        throws Exception;
  }

  public record StageDef(String key, String label) {}

  public record TimeoutDef(Duration after, String to, @Nullable String label) {}

  public record StateDef(
      String name,
      @Nullable String stage,
      boolean terminal,
      @Nullable TerminalOutcome outcome,
      @Nullable TimeoutDef timeout) {}

  public record CorrelationDef(String key, String jsonPath) {}

  public record BarrierDef(String state, List<String> requireAll, String to, @Nullable String label) {}

  public record DispatchTargetDef(
      String code,
      @Nullable String connection,
      @Nullable String pool,
      @Nullable String function,
      @Nullable String path,
      @Nullable String targetUrl) {}

  private record TriggerEntry<S, E>(
      String eventType,
      Class<E> eventClass,
      List<String> from,
      WhenMissing whenMissing,
      @Nullable Duration deferMaxWait,
      List<CorrelationDef> correlate,
      List<String> allowedNextStates,
      List<String> emitsDispatchCodes,
      EventHandler<S, E> handler) {}

  private static final ObjectMapper DEFAULT_MAPPER = new ObjectMapper();

  private final String code;
  private final String name;
  private final @Nullable String description;
  private final @Nullable String scenarioCode;
  private final String availability;
  private final List<String> clientCodes;
  private final String initialState;
  private final Class<S> stateClass;
  private final List<StageDef> stages;
  private final Map<String, StateDef> states;
  private final List<TriggerEntry<S, ?>> triggers;
  private final List<BarrierDef> barriers;
  private final List<DispatchTargetDef> dispatchTargets;
  private final String mermaid;

  private ProcessManagerSpec(
      String code,
      String name,
      @Nullable String description,
      @Nullable String scenarioCode,
      String availability,
      List<String> clientCodes,
      String initialState,
      Class<S> stateClass,
      List<StageDef> stages,
      Map<String, StateDef> states,
      List<TriggerEntry<S, ?>> triggers,
      List<BarrierDef> barriers,
      List<DispatchTargetDef> dispatchTargets) {
    this.code = code;
    this.name = name;
    this.description = description;
    this.scenarioCode = scenarioCode;
    this.availability = availability;
    this.clientCodes = List.copyOf(clientCodes);
    this.initialState = initialState;
    this.stateClass = stateClass;
    this.stages = List.copyOf(stages);
    this.states = Collections.unmodifiableMap(new LinkedHashMap<>(states));
    this.triggers = List.copyOf(triggers);
    this.barriers = List.copyOf(barriers);
    this.dispatchTargets = List.copyOf(dispatchTargets);
    validate();
    this.mermaid = generateMermaid();
  }

  public static <S> Builder<S> builder(String code, Class<S> stateClass) {
    return new Builder<>(Objects.requireNonNull(code, "code"), Objects.requireNonNull(stateClass, "stateClass"));
  }

  public String code() { return code; }
  public String name() { return name; }
  public @Nullable String scenarioCode() { return scenarioCode; }
  public String mermaid() { return mermaid; }

  /** Handles a raw JSON {@code DecisionRequest} body and returns the JSON {@code DecisionResponse}. */
  public String handleJson(String bodyJson) throws Exception {
    return handleJson(bodyJson, DEFAULT_MAPPER);
  }

  public String handleJson(String bodyJson, ObjectMapper mapper) throws Exception {
    ProcessDecisionRequest req = mapper.readValue(bodyJson, ProcessDecisionRequest.class);
    ProcessDecision<S> decision = handle(req, mapper);
    return mapper.writeValueAsString(decision.toWireMap(mapper));
  }

  /** Evaluates one parsed {@code DecisionRequest} against the matching typed Java event handler. */
  public ProcessDecision<S> handle(ProcessDecisionRequest req) throws Exception {
    return handle(req, DEFAULT_MAPPER);
  }

  public ProcessDecision<S> handle(ProcessDecisionRequest req, ObjectMapper mapper) throws Exception {
    String eventType = req.trigger().eventType();
    if (eventType == null || eventType.isBlank()) {
      return ProcessDecision.noOp();
    }
    TriggerEntry<S, ?> match = selectTrigger(eventType, req.instance().state(), req.instance().isNew());
    if (match == null) {
      return ProcessDecision.noOp();
    }
    S stateData = null;
    JsonNode rawData = req.instance().data();
    if (rawData != null && !rawData.isNull()) {
      stateData = mapper.treeToValue(rawData, stateClass);
    }
    var typedInst = new ProcessDecisionRequest.TypedInstance<>(req.instance(), stateData);
    return invokeEntry(match, typedInst, req.trigger().data(), mapper);
  }

  private <E> ProcessDecision<S> invokeEntry(
      TriggerEntry<S, E> entry,
      ProcessDecisionRequest.TypedInstance<S> inst,
      @Nullable JsonNode eventData,
      ObjectMapper mapper)
      throws Exception {
    E ev = eventData == null || eventData.isNull()
        ? mapper.readValue("{}", entry.eventClass())
        : mapper.treeToValue(eventData, entry.eventClass());
    return entry.handler().handle(inst, ev);
  }

  private @Nullable TriggerEntry<S, ?> selectTrigger(String eventType, String currentState, boolean isNew) {
    TriggerEntry<S, ?> anyFallback = null;
    for (TriggerEntry<S, ?> tr : triggers) {
      if (!tr.eventType().equals(eventType)) {
        continue;
      }
      if (isNew && tr.from().contains(FROM_START)) {
        return tr;
      }
      if (tr.from().contains(currentState)) {
        return tr;
      }
      if (tr.from().contains(FROM_ANY_ACTIVE) && anyFallback == null) {
        anyFallback = tr;
      }
    }
    return anyFallback;
  }

  /** Exports the canonical {@code graph} object matching Go's {@code processmanager.Graph}. */
  public Map<String, Object> toGraphMap() {
    Map<String, Object> g = new LinkedHashMap<>();
    g.put("schemaVersion", 1);
    g.put("code", code);
    g.put("name", name);
    if (description != null && !description.isEmpty()) {
      g.put("description", description);
    }
    if (scenarioCode != null && !scenarioCode.isEmpty()) {
      g.put("scenarioCode", scenarioCode);
    }
    g.put("availability", availability);
    if (!clientCodes.isEmpty()) {
      g.put("clientCodes", clientCodes);
    }
    g.put("initialState", initialState);
    if (!stages.isEmpty()) {
      List<Map<String, Object>> stList = new ArrayList<>();
      for (StageDef st : stages) {
        stList.add(Map.of("key", st.key(), "label", st.label()));
      }
      g.put("stages", stList);
    }
    Map<String, Object> stateMap = new LinkedHashMap<>();
    for (StateDef sd : states.values()) {
      Map<String, Object> sm = new LinkedHashMap<>();
      if (sd.stage() != null && !sd.stage().isEmpty()) {
        sm.put("stage", sd.stage());
      }
      if (sd.terminal()) {
        sm.put("terminal", true);
        if (sd.outcome() != null) {
          sm.put("outcome", sd.outcome().name());
        }
      }
      if (sd.timeout() != null) {
        Map<String, Object> tm = new LinkedHashMap<>();
        tm.put("after", ProcessDecision.formatGoDuration(sd.timeout().after()));
        tm.put("to", sd.timeout().to());
        if (sd.timeout().label() != null) {
          tm.put("label", sd.timeout().label());
        }
        sm.put("timeout", tm);
      }
      stateMap.put(sd.name(), sm);
    }
    g.put("states", stateMap);

    List<Map<String, Object>> trigList = new ArrayList<>(triggers.size());
    for (TriggerEntry<S, ?> tr : triggers) {
      Map<String, Object> tm = new LinkedHashMap<>();
      tm.put("eventType", tr.eventType());
      tm.put("from", tr.from());
      tm.put("whenMissing", tr.whenMissing().name());
      if (tr.deferMaxWait() != null) {
        tm.put("deferMaxWait", ProcessDecision.formatGoDuration(tr.deferMaxWait()));
      }
      List<Map<String, Object>> corrList = new ArrayList<>(tr.correlate().size());
      for (CorrelationDef c : tr.correlate()) {
        corrList.add(Map.of("key", c.key(), "path", c.jsonPath()));
      }
      tm.put("correlate", corrList);
      tm.put("mode", "FUNCTION");
      tm.put("allowedNextStates", tr.allowedNextStates());
      if (!tr.emitsDispatchCodes().isEmpty()) {
        tm.put("emitsDispatchCodes", tr.emitsDispatchCodes());
      }
      trigList.add(tm);
    }
    g.put("triggers", trigList);

    if (!barriers.isEmpty()) {
      List<Map<String, Object>> bList = new ArrayList<>(barriers.size());
      for (BarrierDef b : barriers) {
        Map<String, Object> bm = new LinkedHashMap<>();
        bm.put("state", b.state());
        bm.put("requireAll", b.requireAll());
        bm.put("to", b.to());
        if (b.label() != null) {
          bm.put("label", b.label());
        }
        bList.add(bm);
      }
      g.put("barriers", bList);
    }

    if (!dispatchTargets.isEmpty()) {
      List<Map<String, Object>> dtList = new ArrayList<>(dispatchTargets.size());
      for (DispatchTargetDef dt : dispatchTargets) {
        Map<String, Object> dm = new LinkedHashMap<>();
        dm.put("code", dt.code());
        if (dt.connection() != null) dm.put("connection", dt.connection());
        if (dt.pool() != null) dm.put("pool", dt.pool());
        if (dt.function() != null) dm.put("function", dt.function());
        if (dt.path() != null) dm.put("path", dt.path());
        if (dt.targetUrl() != null) dm.put("targetUrl", dt.targetUrl());
        dtList.add(dm);
      }
      g.put("dispatchTargets", dtList);
    }
    return g;
  }

  /** Exports one {@code processManagers[]} entry for {@code META-INF/flowcatalyst/function.json}. */
  public Map<String, Object> toDescribeEntry(String endpointPath) {
    Map<String, Object> entry = new LinkedHashMap<>();
    entry.put("endpointPath", Objects.requireNonNull(endpointPath, "endpointPath"));
    entry.put("graph", toGraphMap());
    entry.put("mermaid", mermaid);
    return entry;
  }

  public String toDescribeEntryJson(String endpointPath) {
    return DEFAULT_MAPPER.writeValueAsString(toDescribeEntry(endpointPath));
  }

  private void validate() {
    List<String> errs = new ArrayList<>();
    if (code.split(":", -1).length != 3) {
      errs.add("code must have 3 colon-separated segments");
    }
    if (name.isBlank()) {
      errs.add("name is required");
    }
    StateDef init = states.get(initialState);
    if (init == null) {
      errs.add("initialState '" + initialState + "' not declared");
    } else if (init.terminal()) {
      errs.add("initialState '" + initialState + "' cannot be terminal");
    }
    boolean hasTerminal = false;
    Map<String, List<String>> adj = new HashMap<>();
    for (StateDef sd : states.values()) {
      if (sd.terminal()) {
        hasTerminal = true;
      } else if (sd.timeout() != null) {
        if (!states.containsKey(sd.timeout().to())) {
          errs.add("state '" + sd.name() + "' timeout target '" + sd.timeout().to() + "' not found");
        } else {
          adj.computeIfAbsent(sd.name(), k -> new ArrayList<>()).add(sd.timeout().to());
        }
      }
    }
    if (!hasTerminal) {
      errs.add("at least one terminal state is required");
    }
    boolean hasStarter = false;
    for (TriggerEntry<S, ?> tr : triggers) {
      if (tr.whenMissing() == WhenMissing.START_IF_MISSING) {
        hasStarter = true;
      }
      if (tr.correlate().isEmpty()) {
        errs.add("trigger " + tr.eventType() + " requires at least one correlation extractor");
      }
      if (tr.allowedNextStates().isEmpty()) {
        errs.add("trigger " + tr.eventType() + " requires allowedNextStates");
      }
      List<String> fromExpanded = new ArrayList<>();
      for (String f : tr.from()) {
        if (FROM_START.equals(f)) {
          fromExpanded.add(initialState);
        } else if (FROM_ANY_ACTIVE.equals(f)) {
          for (StateDef sd : states.values()) {
            if (!sd.terminal()) fromExpanded.add(sd.name());
          }
        } else {
          if (!states.containsKey(f)) {
            errs.add("trigger " + tr.eventType() + " unknown from state '" + f + "'");
          } else {
            fromExpanded.add(f);
          }
        }
      }
      for (String ns : tr.allowedNextStates()) {
        if (!states.containsKey(ns)) {
          errs.add("trigger " + tr.eventType() + " unknown nextState '" + ns + "'");
        } else {
          for (String fs : fromExpanded) {
            adj.computeIfAbsent(fs, k -> new ArrayList<>()).add(ns);
          }
        }
      }
    }
    if (!hasStarter) {
      errs.add("at least one trigger must declare startIfMissing()");
    }
    for (BarrierDef b : barriers) {
      if (!states.containsKey(b.state()) || !states.containsKey(b.to())) {
        errs.add("barrier references unknown state");
      } else {
        adj.computeIfAbsent(b.state(), k -> new ArrayList<>()).add(b.to());
      }
    }
    if (errs.isEmpty()) {
      Set<String> visited = new HashSet<>();
      ArrayDeque<String> q = new ArrayDeque<>();
      visited.add(initialState);
      q.add(initialState);
      while (!q.isEmpty()) {
        String cur = q.removeFirst();
        for (String nxt : adj.getOrDefault(cur, List.of())) {
          if (visited.add(nxt)) q.addLast(nxt);
        }
      }
      TreeSet<String> unreachable = new TreeSet<>(states.keySet());
      unreachable.removeAll(visited);
      if (!unreachable.isEmpty()) {
        errs.add("unreachable states: " + String.join(", ", unreachable));
      }
    }
    if (!errs.isEmpty()) {
      throw new IllegalStateException("Invalid ProcessManagerSpec '" + code + "': " + String.join("; ", errs));
    }
  }

  private String generateMermaid() {
    StringBuilder sb = new StringBuilder("stateDiagram-v2\n");
    TreeSet<String> startEdges = new TreeSet<>();
    for (TriggerEntry<S, ?> tr : triggers) {
      if (tr.whenMissing() != WhenMissing.START_IF_MISSING) continue;
      String lbl = formatTriggerLabel(tr);
      for (String to : tr.allowedNextStates()) {
        startEdges.add("    [*] --> " + mermaidId(to) + " : " + lbl + "\n");
      }
    }
    if (startEdges.isEmpty()) {
      startEdges.add("    [*] --> " + mermaidId(initialState) + "\n");
    }
    startEdges.forEach(sb::append);

    TreeSet<String> edges = new TreeSet<>();
    for (TriggerEntry<S, ?> tr : triggers) {
      String lbl = formatTriggerLabel(tr);
      for (String f : tr.from()) {
        if (FROM_START.equals(f) || FROM_ANY_ACTIVE.equals(f)) continue;
        for (String to : tr.allowedNextStates()) {
          edges.add("    " + mermaidId(f) + " --> " + mermaidId(to) + " : " + lbl + "\n");
        }
      }
    }
    for (BarrierDef b : barriers) {
      String lbl = b.label() != null ? b.label() : "all(" + String.join(", ", new TreeSet<>(b.requireAll())) + ")";
      edges.add("    " + mermaidId(b.state()) + " --> " + mermaidId(b.to()) + " : " + sanitize(lbl) + "\n");
    }
    List<String> sortedStates = new ArrayList<>(states.keySet());
    Collections.sort(sortedStates);
    for (String stName : sortedStates) {
      StateDef sd = states.get(stName);
      if (sd != null && sd.timeout() != null) {
        String lbl = sd.timeout().label() != null
            ? sd.timeout().label()
            : "timeout " + ProcessDecision.formatGoDuration(sd.timeout().after());
        edges.add("    " + mermaidId(stName) + " --> " + mermaidId(sd.timeout().to()) + " : " + sanitize(lbl) + "\n");
      }
    }
    edges.forEach(sb::append);

    TreeSet<String> anyEdges = new TreeSet<>();
    List<String> active = sortedStates.stream()
        .filter(n -> !Objects.requireNonNull(states.get(n)).terminal())
        .toList();
    for (TriggerEntry<S, ?> tr : triggers) {
      if (!tr.from().contains(FROM_ANY_ACTIVE)) continue;
      String lbl = "any active, " + formatTriggerLabel(tr);
      if (active.size() <= 3) {
        for (String a : active) {
          for (String to : tr.allowedNextStates()) {
            anyEdges.add("    " + mermaidId(a) + " --> " + mermaidId(to) + " : " + lbl + "\n");
          }
        }
      } else {
        for (String to : tr.allowedNextStates()) {
          anyEdges.add("    note right of " + mermaidId(to) + " : " + lbl + "\n");
        }
      }
    }
    anyEdges.forEach(sb::append);

    for (String stName : sortedStates) {
      StateDef sd = states.get(stName);
      if (sd != null && sd.terminal()) {
        sb.append("    ").append(mermaidId(stName)).append(" --> [*]\n");
      }
    }
    return sb.toString();
  }

  private static String formatTriggerLabel(TriggerEntry<?, ?> tr) {
    String lbl = tr.eventType().replace(":", "∶");
    if (!tr.emitsDispatchCodes().isEmpty()) {
      List<String> jobs = tr.emitsDispatchCodes().stream().sorted().map(c -> c.replace(":", "∶")).toList();
      lbl += " / dispatch " + String.join(", ", jobs);
    }
    return sanitize(lbl);
  }

  private static String mermaidId(String s) {
    return s.replace('-', '_');
  }

  private static String sanitize(String s) {
    return s.replace("-->", " to ").replace("->", " to ").replace(":", "∶").replace("\n", " ").trim();
  }

  // --- Fluent Builders ---

  public static final class Builder<S> {
    private final String code;
    private final Class<S> stateClass;
    private String name = "";
    private @Nullable String description;
    private @Nullable String scenarioCode;
    private String availability = "GLOBAL";
    private final List<String> clientCodes = new ArrayList<>();
    private String initialState = "";
    private final List<StageDef> stages = new ArrayList<>();
    private final Map<String, StateDef> states = new LinkedHashMap<>();
    private final List<TriggerEntry<S, ?>> triggers = new ArrayList<>();
    private final List<BarrierDef> barriers = new ArrayList<>();
    private final List<DispatchTargetDef> dispatchTargets = new ArrayList<>();

    private Builder(String code, Class<S> stateClass) {
      this.code = code;
      this.stateClass = stateClass;
    }

    public Builder<S> name(String name) { this.name = name; return this; }
    public Builder<S> description(String description) { this.description = description; return this; }
    public Builder<S> scenario(String scenarioCode) { this.scenarioCode = scenarioCode; return this; }
    public Builder<S> initialState(String state) { this.initialState = state; return this; }

    public Builder<S> clientScoped(String... codes) {
      this.availability = "CLIENT_SCOPED";
      Collections.addAll(this.clientCodes, codes);
      return this;
    }

    public Builder<S> stage(String key, String label) {
      this.stages.add(new StageDef(key, label));
      return this;
    }

    public Builder<S> state(String name) {
      this.states.put(name, new StateDef(name, null, false, null, null));
      return this;
    }

    public Builder<S> state(String name, @Nullable String stage, @Nullable TimeoutDef timeout) {
      this.states.put(name, new StateDef(name, stage, false, null, timeout));
      return this;
    }

    public Builder<S> terminal(String name, TerminalOutcome outcome) {
      this.states.put(name, new StateDef(name, null, true, outcome, null));
      return this;
    }

    public Builder<S> barrier(String state, List<String> requireAll, String to, @Nullable String label) {
      this.barriers.add(new BarrierDef(state, List.copyOf(requireAll), to, label));
      return this;
    }

    public Builder<S> dispatchTarget(String code, @Nullable String connection) {
      this.dispatchTargets.add(new DispatchTargetDef(code, connection, null, null, null, null));
      return this;
    }

    public <E> TriggerBuilder<S, E> onEvent(String eventType, Class<E> eventClass) {
      return new TriggerBuilder<>(this, eventType, eventClass);
    }

    public <E> TriggerBuilder<S, E> onAnyActive(String eventType, Class<E> eventClass) {
      return new TriggerBuilder<>(this, eventType, eventClass).from(FROM_ANY_ACTIVE).ignoreIfMissing();
    }

    public ProcessManagerSpec<S> build() {
      return new ProcessManagerSpec<>(
          code, name, description, scenarioCode, availability, clientCodes,
          initialState, stateClass, stages, states, triggers, barriers, dispatchTargets);
    }
  }

  public static final class TriggerBuilder<S, E> {
    private final Builder<S> parent;
    private final String eventType;
    private final Class<E> eventClass;
    private final List<String> from = new ArrayList<>();
    private WhenMissing whenMissing = WhenMissing.IGNORE_IF_MISSING;
    private @Nullable Duration deferMaxWait;
    private final List<CorrelationDef> correlate = new ArrayList<>();
    private final List<String> allowedNextStates = new ArrayList<>();
    private final List<String> emitsDispatchCodes = new ArrayList<>();

    private TriggerBuilder(Builder<S> parent, String eventType, Class<E> eventClass) {
      this.parent = parent;
      this.eventType = eventType;
      this.eventClass = eventClass;
    }

    public TriggerBuilder<S, E> from(String... states) {
      Collections.addAll(this.from, states);
      return this;
    }

    public TriggerBuilder<S, E> startIfMissing() {
      this.whenMissing = WhenMissing.START_IF_MISSING;
      if (!this.from.contains(FROM_START)) {
        this.from.add(FROM_START);
      }
      return this;
    }

    public TriggerBuilder<S, E> deferIfMissing(Duration maxWait) {
      this.whenMissing = WhenMissing.DEFER_IF_MISSING;
      this.deferMaxWait = maxWait;
      return this;
    }

    public TriggerBuilder<S, E> ignoreIfMissing() {
      this.whenMissing = WhenMissing.IGNORE_IF_MISSING;
      return this;
    }

    public TriggerBuilder<S, E> correlate(String key, String jsonPath) {
      this.correlate.add(new CorrelationDef(key, jsonPath));
      return this;
    }

    public TriggerBuilder<S, E> transitionsTo(String... states) {
      Collections.addAll(this.allowedNextStates, states);
      return this;
    }

    public TriggerBuilder<S, E> emits(String... dispatchCodes) {
      Collections.addAll(this.emitsDispatchCodes, dispatchCodes);
      return this;
    }

    public Builder<S> handle(EventHandler<S, E> handler) {
      parent.triggers.add(
          new TriggerEntry<>(
              eventType,
              eventClass,
              List.copyOf(from),
              whenMissing,
              deferMaxWait,
              List.copyOf(correlate),
              List.copyOf(allowedNextStates),
              List.copyOf(emitsDispatchCodes),
              Objects.requireNonNull(handler, "handler")));
      return parent;
    }
  }
}
