using System.Reflection;
using System.Reflection.Metadata;

namespace DotNetVisualizer.Core;

public sealed record InheritanceNode(string Id, string Name, string Type, string Namespace, bool Nested, int Token);
public sealed record InheritanceEdge(string From, string To, string Relation);
public sealed record MethodNode(string Id, string Name, string ParentClass, int Token);
public sealed record MethodEdge(string From, string To, string Relation, string FromClass, string ToClass);

/// <summary>How many types, interfaces, methods and method bodies could not be read (a damaged or unusual file never looks like a clean one).</summary>
public sealed record SkippedItems(int Types, int Methods, int Interfaces, int Bodies)
{
    public bool Complete => Types + Methods + Interfaces + Bodies == 0;
}

/// <summary>One kind of risky call: how often it occurs and from which methods (the first few).</summary>
public sealed class RiskHit
{
    public int Count;
    public List<string> Callers { get; } = new();
}

/// <summary>What the engine reads from one assembly: its types, its call graph, its risky calls and the sizes of its methods.</summary>
public sealed class CallGraph
{
    public List<string> ClassList { get; init; } = new();
    public List<InheritanceNode> InheritanceNodes { get; init; } = new();
    public List<InheritanceEdge> InheritanceEdges { get; init; } = new();
    public List<MethodNode> MethodNodes { get; init; } = new();
    public List<MethodEdge> MethodEdges { get; init; } = new();
    public List<(string From, string To)> CallPairs { get; init; } = new();
    /// <summary>
    /// Calls on an interface or abstract method, paired with each implementation in this assembly. Which one runs is only known at
    /// run time, so these are kept apart from <see cref="CallPairs"/>.
    /// </summary>
    public List<(string From, string To)> MayCallPairs { get; init; } = new();
    /// <summary>True when <see cref="MayCallPairs"/> stopped at its limit, so loops through the rest are not reported.</summary>
    public bool MayCallsTruncated { get; init; }
    /// <summary>method id -> label and owning class</summary>
    public Dictionary<string, (string Name, string Class)> MethodDisplay { get; init; } = new();
    public Dictionary<(RiskyApiRule Rule, string Api), RiskHit> RiskHits { get; init; } = new();
    public Dictionary<string, (int Complexity, int IlSize)> MethodMetrics { get; init; } = new();
    public Dictionary<string, (MethodDefinitionHandle Handle, MethodAttributes Attributes, bool HasAttributes, string Name, string ParentClass)> MethodMeta { get; init; } = new();
    /// <summary>tokens of methods whose address is taken (ldftn / ldvirtftn)</summary>
    public HashSet<int> DelegateTargets { get; init; } = new();
    /// <summary>static constructors are not graph nodes, but what they call still counts as used</summary>
    public List<int> StaticInitBodies { get; init; } = new();
    /// <summary>method id -> hash of its body; filled only when the graph was read with hashBodies</summary>
    public Dictionary<string, string> MethodBodyHashes { get; init; } = new();
    public SkippedItems Skipped { get; init; } = new(0, 0, 0, 0);

    /// <summary>caller id -> callee ids, the form the cycle detector takes</summary>
    public Dictionary<string, List<string>> BuildAdjacencyList()
    {
        var adjacency = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var (from, to) in CallPairs)
        {
            if (!adjacency.TryGetValue(from, out var callees))
                adjacency[from] = callees = new List<string>();
            callees.Add(to);
        }
        return adjacency;
    }

    /// <summary>
    /// Loops that need a "may call" edge. Loops that share methods form one tangle, and each tangle gives its shortest loop (in
    /// the detector's form, first element repeated at the end) and its number of methods: one edge into a much-implemented
    /// interface can otherwise mean thousands of loops.
    /// </summary>
    public List<(List<string> Loop, int TangledMethods)> FindPossibleCycles()
    {
        var group = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);   // union-find over the methods of the loops
        string Root(string method)
        {
            while (!group[method].Equals(method, StringComparison.OrdinalIgnoreCase)) method = group[method] = group[group[method]];
            return method;
        }

        var loops = LoopsPerMayCall();
        foreach (var loop in loops)
            foreach (var method in loop)
            {
                if (!group.ContainsKey(method)) group[method] = method;
                group[Root(method)] = Root(loop[0]);
            }

        var sizes = group.Keys.ToList().GroupBy(Root, StringComparer.OrdinalIgnoreCase).ToDictionary(g => g.Key, g => g.Count(), StringComparer.OrdinalIgnoreCase);
        return loops.GroupBy(loop => Root(loop[0]), StringComparer.OrdinalIgnoreCase)
            .Select(g => (g.OrderBy(l => l.Count).ThenBy(l => string.Join("\n", l.OrderBy(m => m, StringComparer.Ordinal)), StringComparer.Ordinal).First(), sizes[g.Key]))
            .ToList();
    }

    /// <summary>For each "may call" edge in a loop, the shortest way back. Searched edge by edge, because the detector visits a method
    /// once and a certain loop could hide them.</summary>
    private List<List<string>> LoopsPerMayCall()
    {
        var adjacency = BuildAdjacencyList();
        foreach (var (from, to) in MayCallPairs)
        {
            if (!adjacency.TryGetValue(from, out var callees))
                adjacency[from] = callees = new List<string>();
            callees.Add(to);
        }

        var cycles = new List<List<string>>();
        // one breadth-first search per implementation answers every caller of it
        foreach (var edges in MayCallPairs.GroupBy(p => p.To, StringComparer.OrdinalIgnoreCase))
        {
            var wanted = new HashSet<string>(edges.Select(e => e.From), StringComparer.OrdinalIgnoreCase);
            var cameFrom = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase) { [edges.Key] = null };
            var queue = new Queue<string>();
            queue.Enqueue(edges.Key);
            while (queue.Count > 0 && wanted.Count > 0)
            {
                var node = queue.Dequeue();
                if (wanted.Remove(node))
                {
                    var cycle = new List<string>();
                    for (string? step = node; step != null; step = cameFrom[step]) cycle.Add(step);
                    cycle.Reverse();                    // implementation ... caller
                    cycle.Add(edges.Key);               // and the may-call edge closes it
                    cycles.Add(cycle);
                }
                if (!adjacency.TryGetValue(node, out var next)) continue;
                foreach (var callee in next)
                    if (!cameFrom.ContainsKey(callee)) { cameFrom[callee] = node; queue.Enqueue(callee); }
            }
        }
        return cycles;
    }
}
