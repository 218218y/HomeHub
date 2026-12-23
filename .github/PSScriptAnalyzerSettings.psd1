@{
    ExcludeRules = @(
        # Scripts that a person runs in a console and that report progress to it.
        'PSAvoidUsingWriteHost'
        # Rules for published modules. These are internal functions of one script.
        'PSUseShouldProcessForStateChangingFunctions'
        'PSUseSingularNouns'
        'PSAvoidUsingPositionalParameters'
        # Does not see a parameter that is read inside a function or that only selects a parameter set.
        'PSReviewUnusedParameter'
    )
}
