using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;

namespace DotNetVisualizer.Core;

/// <summary>
/// Which methods of this assembly can run when an interface or abstract method is called: every implementation a concrete type
/// of the assembly would dispatch to (class hierarchy analysis). Generic interfaces and other assemblies are not followed.
/// </summary>
internal sealed class MayCallTargets
{
    private readonly MetadataReader _reader;
    private readonly List<TypeDefinitionHandle> _concreteTypes;
    private readonly Dictionary<MethodDefinitionHandle, List<MethodDefinitionHandle>> _cache = new();

    public MayCallTargets(MetadataReader reader)
    {
        _reader = reader;
        _concreteTypes = reader.TypeDefinitions
            .Where(t => (reader.GetTypeDefinition(t).Attributes & (TypeAttributes.Interface | TypeAttributes.Abstract)) == 0)
            .ToList();
    }

    public List<MethodDefinitionHandle> Of(MethodDefinitionHandle called)
    {
        if (_cache.TryGetValue(called, out var targets)) return targets;
        _cache[called] = targets = new List<MethodDefinitionHandle>();

        var declaring = _reader.GetMethodDefinition(called).GetDeclaringType();
        bool isInterface = (_reader.GetTypeDefinition(declaring).Attributes & TypeAttributes.Interface) != 0;

        foreach (var type in _concreteTypes)
        {
            var chain = Chain(type);
            MethodDefinitionHandle slot = default;

            if (!isInterface)
            {
                if (chain.Contains(declaring)) slot = called;
            }
            else
            {
                // the implementation is looked for from the class that declares the interface, up through its base classes
                int declarer = chain.FindIndex(t => Declares(t, declaring, new HashSet<TypeDefinitionHandle>()));
                for (int i = declarer; i >= 0 && i < chain.Count && slot.IsNil; i++)
                    slot = Implementation(chain[i], called);
            }

            if (slot.IsNil) continue;
            var target = FinalOverride(chain, slot);
            if (!targets.Contains(target)) targets.Add(target);
        }
        return targets;
    }

    /// <summary>The type and its base classes, nearest first.</summary>
    private List<TypeDefinitionHandle> Chain(TypeDefinitionHandle type)
    {
        var chain = new List<TypeDefinitionHandle>();
        while (!type.IsNil && !chain.Contains(type))   // Contains: a damaged file must not loop
        {
            chain.Add(type);
            type = Definition(_reader.GetTypeDefinition(type).BaseType);
        }
        return chain;
    }

    /// <summary>The type definition behind a base type, also for a generic one (Base&lt;int&gt;); nil when it is in another assembly.</summary>
    private TypeDefinitionHandle Definition(EntityHandle handle)
    {
        if (handle.IsNil) return default;
        if (handle.Kind == HandleKind.TypeDefinition) return (TypeDefinitionHandle)handle;
        if (handle.Kind != HandleKind.TypeSpecification) return default;

        var blob = _reader.GetBlobReader(_reader.GetTypeSpecification((TypeSpecificationHandle)handle).Signature);
        if (blob.ReadSignatureTypeCode() != SignatureTypeCode.GenericTypeInstance) return default;
        blob.ReadCompressedInteger();                                                  // class or value type
        var generic = blob.ReadTypeHandle();
        return generic.Kind == HandleKind.TypeDefinition ? (TypeDefinitionHandle)generic : default;
    }

    private bool Declares(TypeDefinitionHandle type, TypeDefinitionHandle wanted, HashSet<TypeDefinitionHandle> seen)
    {
        if (!seen.Add(type)) return false;   // a damaged file must not loop, and a shared base interface is searched once
        foreach (var handle in _reader.GetTypeDefinition(type).GetInterfaceImplementations())
        {
            var declared = _reader.GetInterfaceImplementation(handle).Interface;
            if (declared.Kind == HandleKind.TypeDefinition &&
                ((TypeDefinitionHandle)declared == wanted || Declares((TypeDefinitionHandle)declared, wanted, seen)))
                return true;
        }
        return false;
    }

    /// <summary>What this one type offers for an interface method: an explicit implementation, else a public method of the same signature.</summary>
    private MethodDefinitionHandle Implementation(TypeDefinitionHandle type, MethodDefinitionHandle interfaceMethod)
    {
        var definition = _reader.GetTypeDefinition(type);
        foreach (var handle in definition.GetMethodImplementations())
        {
            var explicitImpl = _reader.GetMethodImplementation(handle);
            if (explicitImpl.MethodDeclaration == (EntityHandle)interfaceMethod && explicitImpl.MethodBody.Kind == HandleKind.MethodDefinition)
                return (MethodDefinitionHandle)explicitImpl.MethodBody;
        }

        var match = SameSignature(type, interfaceMethod);
        if (match.IsNil) return default;
        var attributes = _reader.GetMethodDefinition(match).Attributes;
        return (attributes & MethodAttributes.MemberAccessMask) == MethodAttributes.Public && (attributes & MethodAttributes.Virtual) != 0 ? match : default;
    }

    /// <summary>The override that runs for the first type of the chain. A method that only hides it ("new") starts another slot.</summary>
    private MethodDefinitionHandle FinalOverride(List<TypeDefinitionHandle> chain, MethodDefinitionHandle slot)
    {
        var current = slot;
        for (int i = chain.IndexOf(_reader.GetMethodDefinition(slot).GetDeclaringType()) - 1; i >= 0; i--)
        {
            var match = SameSignature(chain[i], slot);
            if (match.IsNil) continue;
            var attributes = _reader.GetMethodDefinition(match).Attributes;
            if ((attributes & MethodAttributes.Virtual) == 0 || (attributes & MethodAttributes.NewSlot) != 0) break;
            current = match;
        }
        return current;
    }

    private MethodDefinitionHandle SameSignature(TypeDefinitionHandle type, MethodDefinitionHandle method)
    {
        var wanted = _reader.GetMethodDefinition(method);
        string name = _reader.GetString(wanted.Name);
        string? signature = null;
        foreach (var handle in _reader.GetTypeDefinition(type).GetMethods())
        {
            var candidate = _reader.GetMethodDefinition(handle);
            if (!_reader.StringComparer.Equals(candidate.Name, name)) continue;
            signature ??= Signature(wanted);
            if (Signature(candidate) == signature) return handle;
        }
        return default;
    }

    private string Signature(MethodDefinition method)
    {
        var decoded = method.DecodeSignature(new MethodSignatureTypeProvider(_reader), genericContext: null);
        return $"{decoded.GenericParameterCount} {decoded.ReturnType} ({string.Join(",", decoded.ParameterTypes)})";
    }
}
