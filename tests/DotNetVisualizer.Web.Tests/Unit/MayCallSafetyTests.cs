using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using DotNetVisualizer.Core;
using Xunit;

namespace DotNetVisualizer.Web.Tests.Unit
{
    public class MayCallSafetyTests
    {
        [Fact]
        public void Interfaces_that_inherit_each_other_do_not_hang_the_reader()
        {
            using var pe = new PEReader(new MemoryStream(WithInterfaceCycle()));
            var graph = CallGraphReader.Read(pe, pe.GetMetadataReader());
            Assert.Empty(graph.MayCallPairs);
        }

        [Fact]
        public void May_calls_stop_at_the_limit_and_the_graph_says_so()
        {
            using var pe = new PEReader(File.OpenRead(typeof(MayCallTests).Assembly.Location));
            var all = CallGraphReader.Read(pe, pe.GetMetadataReader());
            var cut = CallGraphReader.Read(pe, pe.GetMetadataReader(), maxMayCalls: 2);

            Assert.False(all.MayCallsTruncated);
            Assert.True(cut.MayCallsTruncated);
            Assert.Equal(2, cut.MayCallPairs.Count);
        }

        // C# rejects "interface A : B" together with "interface B : A", so the assembly is written by hand:
        // those two, a class that implements A, and a method that calls IWork.Work() on an interface the class does not declare.
        private static byte[] WithInterfaceCycle()
        {
            var md = new MetadataBuilder();
            md.AddModule(0, md.GetOrAddString("Cycle.dll"), md.GetOrAddGuid(Guid.NewGuid()), default, default);
            md.AddAssembly(md.GetOrAddString("Cycle"), new Version(1, 0, 0, 0), default, default, 0, AssemblyHashAlgorithm.None);

            var signature = new BlobBuilder();
            new BlobEncoder(signature).MethodSignature(isInstanceMethod: true).Parameters(0, r => r.Void(), _ => { });
            var noArguments = md.GetOrAddBlob(signature);

            const int Work = 1, Go = 2;                       // method rows
            var bodies = new BlobBuilder();
            var il = new InstructionEncoder(new BlobBuilder());
            il.OpCode(ILOpCode.Ldnull);
            il.OpCode(ILOpCode.Callvirt);
            il.Token(MetadataTokens.MethodDefinitionHandle(Work));
            il.OpCode(ILOpCode.Ret);
            int goBody = new MethodBodyStreamEncoder(bodies).AddMethodBody(il);

            TypeDefinitionHandle Type(string name, TypeAttributes attributes, int firstMethod) => md.AddTypeDefinition(
                attributes, default, md.GetOrAddString(name), default, MetadataTokens.FieldDefinitionHandle(1), MetadataTokens.MethodDefinitionHandle(firstMethod));

            const TypeAttributes Interface = TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract;
            Type("<Module>", 0, Work);
            Type("IWork", Interface, Work);
            var a = Type("IA", Interface, Go);
            var b = Type("IB", Interface, Go);
            var c = Type("C", TypeAttributes.Public, Go);

            md.AddMethodDefinition(MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, 0, md.GetOrAddString("Work"), noArguments, -1, MetadataTokens.ParameterHandle(1));
            md.AddMethodDefinition(MethodAttributes.Public, 0, md.GetOrAddString("Go"), noArguments, goBody, MetadataTokens.ParameterHandle(1));
            Assert.Equal(Go, md.GetRowCount(TableIndex.MethodDef));

            md.AddInterfaceImplementation(a, b);
            md.AddInterfaceImplementation(b, a);
            md.AddInterfaceImplementation(c, a);

            var image = new BlobBuilder();
            new ManagedPEBuilder(new PEHeaderBuilder(imageCharacteristics: Characteristics.Dll), new MetadataRootBuilder(md), bodies).Serialize(image);
            return image.ToArray();
        }
    }
}
