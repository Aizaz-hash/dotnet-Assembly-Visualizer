using System;
using DotNetVisualizer.Core;
using DotNetVisualizer.Core.Checks;
using Xunit;

// The shapes under test. They are compiled into this test assembly, which the engine then reads like any other.
namespace DotNetVisualizer.Web.Tests.MayCallShapes
{
    public interface IPaymentService { void Pay(); }
    public class OrderService
    {
        private readonly IPaymentService _payments;
        public OrderService(IPaymentService payments) => _payments = payments;
        public void Place() => _payments.Pay();
    }
    public class PaymentService : IPaymentService
    {
        private readonly OrderService _orders;
        public PaymentService(OrderService orders) => _orders = orders;
        public void Pay() => _orders.Place();
    }

    public interface IExplicit { void Run(); }
    public class ExplicitImpl : IExplicit { void IExplicit.Run() { } }
    public class ExplicitCaller { public void Go(IExplicit x) => x.Run(); }

    public interface IInherited { void Save(); }
    public class SaveBase { public void Save() { } }
    public class SaveDerived : SaveBase, IInherited { }
    public class InheritedCaller { public void Go(IInherited x) => x.Save(); }

    public abstract class Shape { public abstract void Draw(); }
    public class Round : Shape { public override void Draw() { } }
    public class Dot : Round { public override void Draw() { } }
    public class Hiding : Round { public new virtual void Draw() { } }
    public class Painter { public void Paint(Shape s) => s.Draw(); }

    public abstract class Handler { public abstract void Handle(); }
    public class Middle<T> : Handler { public override void Handle() { } }
    public class Leaf : Middle<int> { public override void Handle() { } }
    public class HandlerCaller { public void Go(Handler h) => h.Handle(); }

    // Two methods whose names differ only in case: their lambdas get the same id, apart from the case.
    public class CaseNames
    {
        public void Sweep(int[] items, Shape s) => Array.ForEach(items, _ => s.Draw());
        public void sweep(int[] items, Handler h) => Array.ForEach(items, _ => h.Handle());
    }

    public interface IStep { void Step(); }
    public class Decorator : IStep
    {
        private readonly IStep _inner;
        public Decorator(IStep inner) => _inner = inner;
        public void Step() => _inner.Step();
    }

    public interface IRepo<T> { void Put(T item); }
    public class IntRepo : IRepo<int> { public void Put(int item) { } }
    public class RepoCaller { public void Go(IRepo<int> r) => r.Put(1); }
    public class Disposer { public void Go(IDisposable d) => d.Dispose(); }
    public class Resource : IDisposable { public void Dispose() { } }

    // a certain loop (A <-> B) next to a possible one (B -> IBack -> Back -> A -> B)
    public interface IBack { void Back(); }
    public class Mixed
    {
        public void A(IBack back) => B(back);
        public void B(IBack back) { A(back); back.Back(); }
    }
    public class MixedBack : IBack { public void Back() => new Mixed().A(this); }

    // one tangle: two implementations of the same call, one loop shorter than the other
    public interface ISpoke { void Turn(); }
    public class Hub { public void Spin(ISpoke spoke) => spoke.Turn(); }
    public class ShortSpoke : ISpoke { public void Turn() => new Hub().Spin(this); }
    public class LongSpoke : ISpoke
    {
        public void Turn() => Step();
        private void Step() => new Hub().Spin(this);
    }

    public interface IStart { void Start(); }
    public class Starter : IStart { public void Start() { } }
    public class CtorCaller { public CtorCaller(IStart s) => s.Start(); }
}

namespace DotNetVisualizer.Web.Tests.Unit
{
    public class MayCallTests
    {
        private const string Ns = "DotNetVisualizer.Web.Tests.MayCallShapes.";
        private static readonly CallGraph Graph = AssemblyFile.ReadGraph(typeof(MayCallTests).Assembly.Location);

        // "OrderService.Place" for every may-call target of one caller
        private static string[] MayCalls(string caller) => Graph.MayCallPairs
            .Where(p => p.From.StartsWith(Ns + caller + "("))
            .Select(p => p.To.Substring(Ns.Length, p.To.IndexOf('(') - Ns.Length))
            .OrderBy(n => n, StringComparer.Ordinal).ToArray();

        private static List<CircularDependency> Cycles(string className) =>
            CircularDependencyReport.Find(Graph).Where(c => c.Classes.Contains(Ns + className)).ToList();

        [Fact]
        public void A_call_on_an_interface_may_call_its_implementation_and_stays_out_of_the_certain_calls()
        {
            Assert.Equal(new[] { "PaymentService.Pay" }, MayCalls("OrderService.Place"));
            Assert.DoesNotContain(Graph.CallPairs, p => p.From.StartsWith(Ns + "OrderService.Place("));
        }

        [Fact]
        public void A_loop_through_an_interface_is_reported_as_possible()
        {
            var cycle = Assert.Single(Cycles("OrderService"));
            Assert.True(cycle.ThroughMayCall);
            Assert.Equal(2, cycle.Methods.Count);
            Assert.StartsWith("[WARNING] Possible Circular Dependency Detected (through a may-call edge)", cycle.ToWarningText());
        }

        [Fact]
        public void An_explicit_implementation_is_found() => Assert.Single(MayCalls("ExplicitCaller.Go"), n => n.StartsWith("ExplicitImpl."));

        [Fact]
        public void An_implementation_inherited_from_a_base_class_is_found() => Assert.Equal(new[] { "SaveBase.Save" }, MayCalls("InheritedCaller.Go"));

        [Fact]
        public void An_abstract_method_may_call_every_override_but_not_a_method_that_only_hides_it() =>
            Assert.Equal(new[] { "Dot.Draw", "Round.Draw" }, MayCalls("Painter.Paint"));

        [Fact]
        public void Overrides_below_a_generic_base_class_are_found() => Assert.Equal(new[] { "Leaf.Handle", "Middle`1.Handle" }, MayCalls("HandlerCaller.Go"));

        [Fact]
        public void A_decorator_does_not_get_an_edge_to_itself() => Assert.Empty(MayCalls("Decorator.Step"));

        [Fact]
        public void Generic_interfaces_and_interfaces_from_other_assemblies_are_left_out()
        {
            Assert.Empty(MayCalls("RepoCaller.Go"));
            Assert.Empty(MayCalls("Disposer.Go"));
        }

        [Fact]
        public void A_certain_loop_stays_certain_and_the_possible_one_next_to_it_is_still_found()
        {
            var cycles = Cycles("Mixed");
            var certain = Assert.Single(cycles, c => !c.ThroughMayCall);
            Assert.Equal(2, certain.Methods.Count);
            Assert.Contains(cycles, c => c.ThroughMayCall && c.Methods.Any(m => m.Contains("MixedBack.Back")));
        }

        [Fact]
        public void Loops_that_share_methods_are_one_warning_showing_the_shortest()
        {
            var cycle = Assert.Single(Cycles("Hub"));
            Assert.Equal(2, cycle.Methods.Count);
            Assert.Contains(cycle.Methods, m => m.Contains("ShortSpoke.Turn"));
            Assert.Equal(4, cycle.TangledMethods);
            Assert.Contains("4 methods are tangled together through may-call edges; this is the shortest loop.", cycle.ToWarningText());
        }

        [Fact]
        public void A_loop_that_is_the_whole_tangle_says_nothing_extra() =>
            Assert.DoesNotContain("tangled", Assert.Single(Cycles("OrderService")).ToWarningText());

        [Fact]
        public void The_browser_gets_may_calls_and_possible_loops_apart_from_the_certain_ones()
        {
            var json = SamplePaths.Analyze(typeof(MayCallTests).Assembly.Location);
            static bool Is(System.Text.Json.JsonElement id, string method) => id.GetString()!.StartsWith(Ns + method + "(");

            // [from, to] as positions in methodGraph.nodes: a large library has ~100k of them, too many to repeat the ids
            var nodes = json.GetProperty("methodGraph").GetProperty("nodes").EnumerateArray().Select(n => n.GetProperty("id")).ToList();
            Assert.Contains(json.GetProperty("mayCalls").EnumerateArray(), e => Is(nodes[e[0].GetInt32()], "OrderService.Place") && Is(nodes[e[1].GetInt32()], "PaymentService.Pay"));
            Assert.DoesNotContain(json.GetProperty("methodGraph").GetProperty("edges").EnumerateArray(), e => Is(e.GetProperty("from"), "OrderService.Place"));
            var hub = Assert.Single(json.GetProperty("possibleDeadlocks").EnumerateArray(), c => c.GetProperty("loop").EnumerateArray().Any(m => Is(m, "Hub.Spin")));
            Assert.Equal(4, hub.GetProperty("tangled").GetInt32());
            Assert.DoesNotContain(json.GetProperty("deadlocks").EnumerateArray(), c => c.EnumerateArray().Any(m => Is(m, "Hub.Spin")));
        }

        [Fact]
        public void Names_that_differ_only_in_case_do_not_stop_the_analysis()
        {
            var json = SamplePaths.Analyze(typeof(MayCallTests).Assembly.Location);
            Assert.NotEmpty(json.GetProperty("mayCalls").EnumerateArray());
        }

        [Fact]
        public void A_constructor_with_only_a_may_call_gets_a_node_but_no_metrics_entry()
        {
            var id = Assert.Single(Graph.MayCallPairs, p => p.From.StartsWith(Ns + "CtorCaller..ctor(")).From;
            Assert.Contains(Graph.MethodNodes, n => n.Id == id);
            Assert.False(Graph.MethodDisplay.ContainsKey(id));
        }

        [Fact]
        public void The_dispatcher_sample_may_call_the_worker_but_a_delegate_still_gives_nothing()
        {
            var sample = AssemblyFile.ReadGraph(SamplePaths.MethodCalls);
            Assert.Contains(sample.MayCallPairs, p => p.From.StartsWith("Samples.MethodCalls.Dispatcher.Go(") && p.To.StartsWith("Samples.MethodCalls.Worker.Work("));
            Assert.DoesNotContain(sample.MayCallPairs, p => p.From.StartsWith("Samples.MethodCalls.Dispatcher.ViaDelegate("));
        }
    }
}
